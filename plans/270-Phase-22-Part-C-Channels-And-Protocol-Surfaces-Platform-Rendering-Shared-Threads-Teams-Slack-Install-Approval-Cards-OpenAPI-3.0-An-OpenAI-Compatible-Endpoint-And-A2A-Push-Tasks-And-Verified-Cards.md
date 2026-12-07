# Phase 22 Part C — channels and protocol surfaces: platform rendering, shared threads, Teams, per-workspace Slack, approval cards, OpenAPI 3.0, an OpenAI-compatible endpoint, and A2A push, task listing and verified cards

## Objectives

- Make channel replies read as the platform expects. Today Telegram sends plain text (`packages/hosts/channels/src/telegram.ts:836`, no `parse_mode`), Slack escapes every `mrkdwn` control character (`slack.ts:153-179`), so model Markdown arrives as literal `**` and backticks. Add per-platform rendering on top of plan 263's fence-aware chunker, and let a reply carry files.
- Let one thread be one conversation. Routes are keyed per actor (`runtime-core.ts:41`, `:205-225`), so three people in a Slack thread get three private sessions; mapping them to one session through `resolveBinding` is unsafe (`hosts-channels-evals CH-2`: no per-session serialisation). Add an opt-in shared thread session with one queue per session.
- Give hosts allow-list/authorizer helpers and an audit record per admission and denial.
- Show what an approval approves, and let someone other than the requester approve. Today the card says "Approval required for tool X: <reason>" (`runtime-turn.ts:190-194`) with no arguments, and the token is bound to the requesting actor and principal (`runtime-admit.ts:46-58`), so a designated approver can never press it.
- Serve many Slack workspaces from one runtime: OAuth v2 install and a bot token per team. Today one connection is one bot token (`slack.ts:58`, `:788-805`).
- Add a Microsoft Teams adapter.
- Compile OpenAPI 3.0.x documents (only 3.1 compiles, `packages/tools/openapi/src/compile.ts:341-344`) and read `securitySchemes` so the host maps credentials per scheme instead of by raw header name.
- Serve an agent over OpenAI-compatible Chat Completions and Responses endpoints. None exists: `docs/host.md` has no web handler (its sections are terminal, responses, secrets, interactivity, provider login, remote UI binding), and a repository search of `packages/hosts`, `src` and `apps` for `chat/completions` / `/v1/responses` finds only the kernel's outbound `openai-compatible` provider (`src/models/builtin.ts:12-45`) and host-builder examples that fake an upstream.
- Finish A2A: push notifications (`a2a/src/codec.ts:150-156`, `card.ts:105` refuse them), `ListTasks` (`serve.ts:647-648` answers `unsupportedOperation`), replay on resubscribe, and card signature verification in `connectA2A` (`hosts-protocol HP-S8`: `card.ts:176-208` reads `signatures` and never checks them, while `serveA2A` signs, `card.ts:149-161`, and `docs/host-security.md:221` says to pin keys).

## Expected Outcome

- Slack replies use `mrkdwn`, Telegram uses `parse_mode: "HTML"` with escaped entities, Discord keeps Markdown with mentions off, Signal sends text styles; a model's `<!channel>` or `@everyone` still never pings. A final message's image and document blocks are uploaded as files where the platform allows.
- `threadSessions: "shared"` binds every authorized actor of one thread to one session; turns queue per session; the host supplies the shared ownership scope; a follow-up in a thread the bot already answers needs no mention.
- `allowListAuthorizer({ users, teams, channels, roles })` builds an `authorize` function; `onAdmission(record)` receives one bounded record per admitted, denied or unsupported event.
- Approval cards show the tool name and redacted arguments (sorted JSON, bounded by the platform's text limit); when they do not fit, the card offers no Allow button and says where to decide. `approvers` lets the host name who may decide, and where the card is posted; the decision carries the approver's principal.
- `createSlackInstaller(...)` handles `/slack/install` and the OAuth redirect, stores each team's bot token as a credential ref through a host `SlackInstallationStore`, and `connectSlack({ installations })` resolves the token per team.
- `@arnilo/prism-hosts/channels/teams` (`connectTeams`) receives Bot Framework activities with verified JWTs, replies through the conversation's `serviceUrl`, renders approval cards as Adaptive Cards, and reports health like the other adapters.
- `@arnilo/prism-tools/openapi` compiles 3.0.x documents (nullable, boolean exclusive bounds, `example`) and exposes each operation's `securitySchemes` requirements to the credential resolver; package config maps scheme names to refs.
- `@arnilo/prism-hosts/openai` (`createOpenAIHandler(agent, options)`) serves `GET /v1/models`, `POST /v1/chat/completions` (stateless, streaming and not) and `POST /v1/responses` (stored sessions through `previous_response_id`, streaming events), with required `authorize`, the plan 262 host kit's gate and body reader, and fixed error bodies.
- `serveA2A` accepts push-notification configs (HTTPS through `pinnedFetch`, HMAC-signed payloads, bounded retries), answers `ListTasks` for the caller's tasks, and replays missed frames on `SubscribeToTask`; `connectA2A({ trustedKeys })` verifies ES256 card signatures and refuses an unsigned or wrongly signed card when keys are pinned.

This plan implements roadmap **Phase 22 Part C** (entry written by plan 268 Task 2; Phase 22 is not in `roadmap.md` until that task lands). **Released after 0.15.0; no version bump or publish.** It creates two host-library subpaths (`@arnilo/prism-hosts/channels/teams`, `@arnilo/prism-hosts/openai`) and changes a tool package's accepted documents, so **Task 1 is the phase review**. It proposes no kernel addition; Task 1 confirms that each feature is expressible with the existing kernel API and records the proof, and stops the plan if one is not.

Dependencies (each must be in the tree before the named task):
- Plan **248** (all tasks): Telegram/Signal closed by default, the binding that follows the leaf, routes that are evicted. Before Tasks 2–7.
- Plan **263**: Task 5 (handle health and `onStateChange`), Task 6 (runtime on the handle), Task 8 (per-turn sessions closed, notify lookup), Task 10 (internal adapter kit with the fence-aware chunker and the connect-handle boilerplate). Before Tasks 2–7. The §7.1 "connection health on the handle" item is fully delivered by 263 Tasks 5–6 and plan 269's health/readiness work; this plan does not plan it again, and Task 7's Teams adapter uses 263's state machine.
- Plan **262**: Task 2 (`@arnilo/prism-hosts/kit`), Task 3 (session registry), Task 4 (kernel export `pendingSuspensionOf`), Task 9 (A2A split into `registry.ts`, `task-runner.ts`, `transport.ts`). Before Tasks 5, 9–13.
- Plan **247** Task 7 (A2A derived principal scope). Before Tasks 12–13.
- Plan **254** Task 2 (`SessionContext.ownership`), Task 5 (OpenAPI credentials per call), Task 10 (`decision.resolved.principal`). Before Tasks 5, 8.
- Plan **255** Task 10 (`ceilings.askPreviewChars`: the host never approves from a cut-down view). Task 5 follows the same rule.
- Plan **251** (OpenAPI `OA-S1`), plan **253** (`OA-S3`) and plan **265** (`OA-1`, `OA-S2`, per the brief's allocation; plan 265 is not written yet). Before Task 8.
- Plan **271** (approvals bound to an argument digest, quorum) runs after this plan; Task 5's card carries the digest when 271 lands and does not invent a second binding.

Findings: `hosts-protocol HP-S8` is planned in Task 11. The other new adapters of the `hosts-channels-evals` "New adapters" bullet (owner, 2026-12-05: plan every feature suggestion) are Tasks 14–17: Google Chat, WhatsApp through Twilio, email, and a web widget. Each runs after Task 7, so plan 263's adapter kit is proven by Teams first; Task 17 first decides whether the AG-UI host already covers a web widget and closes if it does. The A2A "durable task registry" bullet is plan 269/262 territory (`hosts-protocol` "Durable interrupt and task registries") and is not planned here; Task 12 lists tasks from the in-memory registry plus suspended sessions, and says so.

The review's probe folder (`code-reviews/2026-12-05-non-memory/probes/`) is git-ignored; the one finding here (`HP-S8`) was found by reading, and its scenario is restated in Task 11.

Cost knobs:
- Task 6 adds one credential-store read per Slack call for an uncached team (cached for `installationCacheMs`, default 300,000).
- Task 7 adds one OAuth client-credentials token request per hour per Teams app and one JWKS fetch per day.
- Task 10 writes one session per stored Responses conversation (`store: true` is the OpenAI default; the handler's default is `store: false` and the README states the trade-off).
- Task 13 sends one HTTPS request per task state change per push config, plus up to `pushMaxAttempts` (default 3) retries.
- Task 14 adds one service-account token request per hour; Task 15 sends one billed Twilio message per reply chunk (WhatsApp and SMS are priced per message by Twilio and Meta); Task 16 sends one email per reply (chunks are not split into several mails).

## Tasks

- [ ] Task 1: Phase review (read-only)
  - Acceptance Criteria:
    - Functional: The task note records, citing `file:line`:
      - (a) **Dependencies landed.** For each dependency in the header, whether it is in the tree and the exact names it shipped (263's `adapter-kit.ts` exports and state machine, `chunkText`; 262's `@arnilo/prism-hosts/kit` exports, `createSessionRegistry`, `pendingSuspensionOf`, the A2A file split; 254's `SessionContext.ownership` and `decision.resolved.principal`; 255's `askPreviewChars`). A dependency not landed blocks the tasks named in the header; the note says which and the plan waits.
      - (b) **Placement per feature.** Each of Tasks 2–17 is classified as host library, package, or kernel, with the proof that no kernel addition is needed. Expected: channels rendering, shared threads, authorizers, approval cards, Slack install and Teams are in `@arnilo/prism-hosts/channels*`; OpenAPI is `@arnilo/prism-tools/openapi`; the OpenAI endpoint is a new host-library subpath (it drives an `Agent` from an external protocol, `references/prism.md` §1 row 5); A2A is `@arnilo/prism-hosts/a2a`. If any task needs a kernel hook, slot or `PackageAPI` member, the note states kind, payload, result, combination rule and error policy, and the plan is re-cut with a kernel task before it.
      - (c) **Teams placement.** Confirms the decision taken here: Teams is a new subpath `./channels/teams` with its file in `packages/hosts/channels/src/teams/` (or `teams.ts` if under 600 lines), following the four existing adapters (`packages/hosts/package.json:13-16`, `scripts/bundles.json:361-389`: each adapter is its own subpath in the `channels` dir). Reason: a host imports only the adapters it uses, and the Teams JWT and Adaptive Card code is not loaded by Slack-only hosts. A plain file inside the `./channels` root entry was rejected because the root would then load every adapter.
      - (d) **OpenAI endpoint assumptions.** `Session.run` accepts `readonly Message[]` (`src/contracts-run-state.ts:348-352`); whether an `assistant` message in run input is appended as history unchanged and whether `system`/`tool` roles are accepted (`hosts-protocol HP-S7`, `src/agent-session/helpers.ts:31-35`). Task 9's role rules depend on this; if `assistant` input is not kept as history the note says what the kernel does and Task 9 is re-cut.
      - (e) **Approval data.** That `pendingSuspensionOf(entries)` gives the pending calls with `call.name` and `call.arguments` (`PendingToolCall`, `src/agent-run-state.ts:30-36`), whether the stored arguments are already redacted, and the redactor the channel runtime holds (`ChannelRuntimeOptions.redactor`, `types.ts:391-417`).
      - (f) **A2A spec.** The A2A 1.0.1 shapes this plan uses: `ListTasks` params (`contextId`, `status`, `pageSize`, `pageToken`) and result; `TaskPushNotificationConfig` (`url`, `token`, `authentication { scheme, credentials }`) and the push-config methods (`serve.ts:649-653`); the card `signatures` JWS form (`card.ts:36-40`, `:146-161`).
      - (g) **Enforcement rows.** The rows two new subpaths need (probe 11): `scripts/bundles.json`, `packages/hosts/package.json` `exports`/`files`, `README.md` per subpath and its `docs/index.md` link, `scripts/packaging.test.ts` (or the hosts bundle tests `scripts/bundles-packed.test.mjs`, `scripts/hosts-bundle.test.mjs`), the compat baseline `scripts/compat-baseline/arnilo__prism-hosts.txt`, `scripts/limits-inventory.json`, `packages/hosts/host-builder/data/api.json`, and the examples rows (`examples/README.md`, `scripts/e2e-coverage.json`).
    - Performance: n/a — read-only.
    - Code Quality: Each finding that changes a later task is written as "Task N assumed X; the code does Y; Task N changes to Z".
    - Security: The note lists every new inbound trust boundary (Teams JWT, Slack OAuth redirect, OpenAI bearer, A2A push targets) and the existing check each reuses.
  - Approach:
    - Documentation Reviewed:
      - `roadmap.md` Part 1 (placement rules), "Out of scope" (`:2632`); `PRODUCT.md`
      - `docs/host.md`, `docs/host-security.md:212-226`, `packages/hosts/channels/README.md`, `packages/hosts/a2a/README.md:17, 85-102`
      - Plans 248, 262, 263, 247, 254, 255 (task lists above)
    - Options Considered:
      - Skip the review because no kernel addition is expected — rejected: two new subpaths need it (`references/prism.md` §2), and Tasks 5 and 9 rest on kernel behavior that must be confirmed first.
    - Chosen Approach:
      - Read the code and the landed plans, write the inventory into the task note, then confirm or re-cut Tasks 2–17.
    - API Notes and Examples:
      ```bash
      timeout 60 graft callers pendingSuspensionOf --depth all
      timeout 60 graft ask "how does session.run treat assistant messages in run input" --source
      ```
    - Files to Create/Edit:
      - `plans/270-…md`: the task note only
    - References:
      - REPORT §7.1 (channels, OpenAPI, OpenAI-compatible rows), §7.2 (channels, A2A rows); hosts-protocol HP-S8
  - Test Cases to Write:
    - none — read-only
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — the review changes no behavior
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 2: Per-platform rendering of replies, and files on the final reply
  - Acceptance Criteria:
    - Functional:
      - New internal module `packages/hosts/channels/src/render.ts` parses the reply's CommonMark subset (paragraphs, emphasis, strong, inline code, fenced code, links, lists, block quotes, headings) into a small AST and renders it per platform:
        - **Slack:** `mrkdwn` (`*bold*`, `_italic_`, `` `code` ``, triple-backtick fences, `<url|label>`). Text outside formatting is escaped as today (`slack.ts:153-179`), so `<!channel>`, `<@U…>` and `<url>` forms written by the model stay literal.
        - **Telegram:** `parse_mode: "HTML"` with `<b>`, `<i>`, `<code>`, `<pre><code class="language-x">`, `<a href>`; every other `<`, `>`, `&` is escaped. A link whose scheme is not `https:`/`http:`/`mailto:` renders as text.
        - **Discord:** Markdown passed through; `allowed_mentions: { parse: [] }` stays on every send (`discord.ts:539, 547, 658`).
        - **Signal:** plain text plus signal-cli `textStyle` ranges (`BOLD`, `ITALIC`, `MONOSPACE`) computed in UTF-16 offsets.
      - Rendering runs after redaction and before 263's `chunkText`, which splits on rendered output and never inside a code block or an entity (`<b>` opened in one Telegram chunk is closed and reopened in the next).
      - Connect option `format: "markdown" | "plain"` per adapter, default `"markdown"`. `"plain"` keeps today's output byte for byte.
      - **Files.** A final assistant message's `image` and `document` blocks (redacted bytes only, never URLs) are sent as files: Slack `files.getUploadURLExternal`/`completeUploadExternal`, Telegram `sendPhoto`/`sendDocument`, Discord multipart attachments, Signal `attachments`. Bounded by a new `maxOutboundFileBytes` (default 10 MiB, hard 50 MiB) and `maxOutboundFiles` (default 4); over either, the reply text says how many files were not sent. Off by default (`sendFiles: false`).
      - A Telegram rejection of the HTML (`400 can't parse entities`) resends the same chunk as plain text once and counts `renderFallbacks` in diagnostics.
    - Performance: One parse per final reply and per throttled preview tick (plan 263 Task 9), linear in text length; no regex with nested quantifiers.
    - Code Quality: One AST and four small renderers; adapters call `render(platform, text)` and lose their local escape code except Slack's control-character escape, which the Slack renderer reuses.
    - Security: No model text can form a mention, a channel broadcast, a `javascript:` link or raw HTML. Files are sent only from the final message's content blocks, never from a URL the model names.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/channels/src/slack.ts:153-179, 634-660`, `telegram.ts:780-845, 991`, `discord.ts:530-550, 640-660`, `signal.ts:645-665`; plan 263 Task 10 (`chunkText`), Task 9 (preview throttle)
      - Slack `mrkdwn` formatting reference; Telegram Bot API "Formatting options" (HTML style); signal-cli JSON-RPC `send` (`textStyle`); Discord "Message Formatting". The executor checks each with the find-docs skill before coding.
    - Options Considered:
      - A Markdown dependency (`marked`, `micromark`) — rejected: the hosts bundle has no Markdown dependency, the subset is small, and a full CommonMark parser renders HTML we would then have to sanitize.
      - Telegram `MarkdownV2` — rejected: its escaping rules are stricter and easier to get wrong than HTML's three characters.
      - Render in each adapter — rejected: four copies of the same parser, which plan 263 Task 10 just removed for the chunker.
    - Chosen Approach:
      - One AST in the adapter kit's neighbor module, a renderer per platform, plain mode kept as an opt-out.
    - API Notes and Examples:
      ```ts
      await connectTelegram(agent, { token: "env:TELEGRAM_TOKEN", authorize, format: "markdown", sendFiles: true });
      render("telegram", "Use `bun test` and **stop**.") // "Use <code>bun test</code> and <b>stop</b>."
      ```
    - Files to Create/Edit:
      - `packages/hosts/channels/src/render.ts`: new; `packages/hosts/channels/src/adapter-kit.ts` (chunker accepts rendered segments)
      - `packages/hosts/channels/src/{slack,telegram/adapter,discord,signal,types,limits,runtime-turn}.ts` (paths after plan 263 Task 10's split)
      - `packages/hosts/channels/src/__tests__/render.test.ts`, `outbound-files.test.ts`: new
      - `scripts/limits-inventory.json`, `docs/limits.md` (`maxOutboundFileBytes`, `maxOutboundFiles`)
      - `scripts/compat-baseline/arnilo__prism-hosts.txt` (additive options), `packages/hosts/host-builder/data/api.json`
      - `packages/hosts/channels/README.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.1 "Channels" row (per-platform Markdown, fence-aware splitting); hosts-channels-evals feature bullet "Platform Markdown rendering and fence-aware splitting; outbound file upload"
  - Test Cases to Write:
    - `slack_renders_bold_code_and_links_and_keeps_broadcasts_literal`: `**a** <!channel>` renders `*a* &lt;!channel&gt;`. Fails today (`**` sent literally).
    - `telegram_html_escapes_everything_outside_tags`.
    - `telegram_entity_is_reopened_across_chunks`.
    - `telegram_parse_error_falls_back_to_plain_once`.
    - `javascript_link_renders_as_text`.
    - `signal_text_styles_use_utf16_offsets` (an emoji before a bold span).
    - `plain_format_is_byte_identical_to_today` (each adapter, recorded fixtures).
    - `final_message_images_are_uploaded_when_enabled` and `files_over_the_cap_are_counted_in_the_text`.
    - Every existing channel suite stays green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — default output format, new connect options
    - Docs pages to create/edit:
      - `packages/hosts/channels/README.md`: "Formatting" and "Files" sections, the `format` and `sendFiles` options, the caps
      - `docs/limits.md`: regenerated
      - `CHANGELOG.md`: `## [Unreleased]`, Added and Changed (default format)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 3: Shared thread sessions
  - Acceptance Criteria:
    - Functional:
      - Runtime option `threadSessions: "per_actor" | "shared"` (default `"per_actor"`, today's behavior).
      - With `"shared"`, an event with a `threadId` maps to a route keyed by `(connectionId, externalConversationId, threadId)` instead of `actorKey` (`runtime-core.ts:41, 205-225`). Events without a thread stay per actor.
      - Every actor is still authorized per event (`authorize`); an actor the host denies gets no turn and does not see the shared session.
      - The shared session's ownership comes from a required host function `sharedOwnership(input: { connectionId, externalConversationId, threadId, identity })` → `OwnershipScope`. Without it, `"shared"` fails construction with `ChannelConfigError` code `ERR_PRISM_CHANNEL_SHARED_OWNERSHIP`. The returned scope must be a narrowing of every participating actor's scope the host accepts; the runtime does not infer it.
      - Turns for one shared session run one at a time through the route queue; a second actor's message while a turn runs is queued (bounded by `maxPendingPerBinding`), never started concurrently. This removes the race of `hosts-channels-evals CH-2` (two users mapped to one session through `resolveBinding`).
      - Each user message is prefixed for the model with a bounded speaker label from the host (`speakerLabel(identity)`, default the principal id), so the agent can tell speakers apart.
      - **Follow-ups.** With `followUps: "thread"` (default off), a message in a thread where the bot has already replied is admitted without a mention. Slack, Discord and Teams adapters read this; Telegram forum topics already admit every message.
      - `/new` in a shared thread starts a new generation for the thread, and `/cancel` cancels the running turn; both require the actor to be authorized for `command`.
      - Approvals in a shared thread go to Task 5's designated approvers; with none configured, the requesting actor decides as today.
    - Performance: One route per shared thread instead of one per actor; route eviction (plan 248 Task 4) applies unchanged.
    - Code Quality: The route key is one function `routeKeyOf(event, mode)`; no second runtime.
    - Security: Shared sessions are opt-in and need a host-chosen scope. Speaker labels are host-derived, never taken from display names.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/channels/src/runtime-core.ts:37-60, 205-300`, `runtime-turn.ts:290-330, 465-490, 515-540`, `runtime-admit.ts:300-389`, `types.ts:146-163`
      - hosts-channels-evals CH-2 (the probe `p3-preview-hang.ts` scenario: `resolveBinding` mapping two users of a thread to one session); plan 248 Task 3 (the preview hang fixed)
      - `plans/backlog.md` — mention-free follow-ups are tracked there; the executor greps "follow-up" and cites or closes the entry in the task note
    - Options Considered:
      - Document `resolveBinding` as the way to share — rejected: it gives a shared session id without a shared queue, which is exactly the race the review found.
      - Default the scope to the first actor's — rejected: later actors would write into one user's session.
    - Chosen Approach:
      - An opt-in route key per thread with a host-supplied scope and one queue.
    - API Notes and Examples:
      ```ts
      await connectSlack(agent, {
        signingSecret: "env:SLACK_SIGNING", token: "env:SLACK_BOT", authorize,
        threadSessions: "shared", followUps: "thread",
        sharedOwnership: ({ identity }) => ({ tenantId: identity.tenantId }),
      });
      ```
    - Files to Create/Edit:
      - `packages/hosts/channels/src/{runtime-core,runtime-turn,runtime-admit,types,runtime-types,limits}.ts`, `slack.ts`, `discord.ts` (follow-up admission)
      - `packages/hosts/channels/src/__tests__/shared-thread.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`, `packages/hosts/host-builder/data/api.json`, `errors.json`
      - `packages/hosts/channels/README.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.1 "Channels" row (shared thread sessions); hosts-channels-evals feature bullet "Shared thread sessions with per-session serialisation and a mention-free follow-up rule"; hosts-channels-evals CH-2 (the race this replaces)
  - Test Cases to Write:
    - `two_actors_in_a_shared_thread_use_one_session_one_turn_at_a_time`: the second message waits; both answers are in one session. Fails today (two sessions).
    - `shared_mode_without_shared_ownership_fails_construction`.
    - `denied_actor_gets_no_turn_in_a_shared_thread`.
    - `speaker_label_comes_from_the_host`.
    - `follow_up_without_mention_is_admitted_only_when_enabled`.
    - `per_actor_mode_is_unchanged` (existing suites).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — new runtime options and an error code
    - Docs pages to create/edit:
      - `packages/hosts/channels/README.md`: "Shared threads" (scope choice, speaker labels, follow-ups)
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 4: Allow-list authorizers and admission audit records
  - Acceptance Criteria:
    - Functional:
      - New export `allowListAuthorizer({ users?, teams?, channels?, roles?, identityFor })` from `@arnilo/prism-hosts/channels` returns a `ChannelRuntimeOptions.authorize` function. A sender passes when every configured list that applies matches (`externalActorId`, `claims.teamId` / Slack `userTeamId` from plan 263 Task 7, `externalConversationId`, host-resolved roles). `identityFor(input)` maps a passing sender to an `AgentIdentity` and grant revision; the helper never invents an identity.
      - Empty lists deny (no "empty means everything"), matching plan 262's empty allow-list rule.
      - New runtime option `onAdmission(record)` receives one record per `admit` and `notify` outcome: `{ at, connectionId, eventId, action, status, reason?, principal?, conversationHash }`. Conversation and actor ids are SHA-256 hashed with a host key (`auditKey`, ref only) unless `auditRawIds: true`. A throwing `onAdmission` is logged and never changes the admission.
    - Performance: One callback per event; lists are `Set` lookups.
    - Code Quality: The helper is a plain function over the public `authorize` seam; the runtime only gains the callback.
    - Security: Default-deny lists; audit records carry no message text.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/channels/src/types.ts:103-135` (`ChannelAuthorizeInput`, `ChannelAuthorization`), `runtime-admit.ts:300-389`, `identity.ts:3-46`
      - plan 263 Task 7 (Slack claim fields); plan 254 (ownership)
    - Options Considered:
      - Put roles into the runtime — rejected: roles are host data; the helper takes them from `identityFor`/a host `rolesOf`.
    - Chosen Approach:
      - A helper over the existing `authorize` seam plus an audit callback.
    - API Notes and Examples:
      ```ts
      authorize: allowListAuthorizer({ teams: ["T01"], channels: ["T01:C42"], identityFor: (input) => directory.lookup(input) }),
      onAdmission: (record) => audit.write(record),
      auditKey: "env:CHANNEL_AUDIT_KEY",
      ```
    - Files to Create/Edit:
      - `packages/hosts/channels/src/authorizers.ts`: new; `packages/hosts/channels/src/{index,types,runtime-admit,runtime-core}.ts`
      - `packages/hosts/channels/src/__tests__/authorizers.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`, `packages/hosts/host-builder/data/api.json`
      - `packages/hosts/channels/README.md`, `CHANGELOG.md`
    - References:
      - hosts-channels-evals feature bullet "Allow-list/authorizer helpers (by user, team, channel, role) and audit records of admissions and denials"
  - Test Cases to Write:
    - `allow_list_admits_listed_team_and_channel`.
    - `empty_list_denies`.
    - `admission_record_per_outcome_without_text`.
    - `throwing_audit_callback_does_not_change_admission`.
    - `audit_ids_are_keyed_hashes_by_default`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — new export and options
    - Docs pages to create/edit:
      - `packages/hosts/channels/README.md`: "Authorizing senders" and "Admission audit"
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 5: Approval cards that show the arguments, and designated approvers
  - Acceptance Criteria:
    - Functional:
      - **Arguments.** `stageApprovalControls` (`runtime-turn.ts:196-235`) reads the pending call from the session's durable suspension (`pendingSuspensionOf`, plan 262 Task 4) and renders `tool <name>`, the redacted reason, and the redacted arguments as sorted, indented JSON in a code block (Task 2's renderer).
      - When the rendered card would exceed the platform's `maxTextCodeUnits` (`types.ts:39-48`) or the kernel's `ceilings.askPreviewChars` (plan 255 Task 10), the card has no Allow control: it says the arguments are too long to show and that the decision must be made through the host's other surface (`ChannelRuntimeOptions.decisionUrl?(pending)` link when set). The host never approves from a cut-down view.
      - **Designated approvers.** Runtime option `approvers?: (input: { pending, requester: AgentIdentity, route }) => ChannelApproverTarget | Promise<…>` where the target names `identities` (who may decide) and `destination` (`"thread"` — the same conversation — or `{ connectionId, externalConversationId, threadId? }`, for example an approvers' channel).
      - With `approvers` set, approval tokens are created for each listed approver's scope, not the requester's; `handleApproval` (`runtime-admit.ts:34-90`) accepts a click whose authorized identity is one of the listed approvers (principal and grant revision checked as today), from the named destination. The requester alone cannot approve unless listed.
      - The resume passes the approver's principal in the run options so `decision.resolved.principal` (plan 254 Task 10) names the approver; the requester's conversation gets a notice "Approved by <label>" or "Denied by <label>".
      - Without `approvers`, behavior is unchanged except for the argument display.
      - When plan 271 has landed, the token record stores 271's argument digest and the resume passes it; this task adds no digest of its own.
    - Performance: One extra store read per approval card (the suspension entries), already read by `hydrateRoute`.
    - Code Quality: One card builder per platform through the adapter kit (Slack blocks, Telegram inline keyboard, Discord components, Teams Adaptive Card in Task 7); the core decides who may approve.
    - Security: Arguments are redacted with the channel redactor before rendering; approvers are host-named identities, never taken from message text or display names; a token for one approver cannot be used by another (the token store is scoped per approver).
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/channels/src/runtime-turn.ts:185-235, 590-600`, `runtime-admit.ts:34-90`, `approvals.ts:1-140`, `types.ts:39-58, 165-181`
      - `src/contracts-run-state.ts:43-62` (`PendingDecision`, no arguments), `src/agent-run-state.ts:30-46` (`PendingToolCall.call`), `src/agent-session/session/assemble.ts:102-111, 192` (the kernel's argument preview for `host.ui` confirm)
      - Plan 255 Task 10, plan 254 Task 10, plan 271 (scope note)
    - Options Considered:
      - Add arguments to `PendingDecision` in the kernel — rejected: the durable suspension already holds the call; a second copy in the event would need its own redaction and size rules.
      - Truncate long arguments — rejected: plan 255's rule; an approver must see what they approve.
      - Let any member of the conversation approve — rejected: in a shared channel that is anyone who can type.
    - Chosen Approach:
      - Read the call from the suspension, render it fully or not at all, and bind tokens to host-named approvers.
    - API Notes and Examples:
      ```ts
      approvers: async ({ pending, requester }) => ({
        identities: await directory.approversFor(requester.tenantId, pending.scope.toolName),
        destination: { connectionId: "slack", externalConversationId: "T01:C-approvals" },
      }),
      ```
    - Files to Create/Edit:
      - `packages/hosts/channels/src/{runtime-turn,runtime-admit,approvals,types,adapter-kit}.ts`, `slack.ts`, `telegram/adapter.ts`, `discord.ts`, `signal.ts`
      - `packages/hosts/channels/src/__tests__/approval-cards.test.ts`, `designated-approvers.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`, `packages/hosts/host-builder/data/api.json`
      - `packages/hosts/channels/README.md`, `docs/host-security.md` (channel approvals paragraph), `CHANGELOG.md`
    - References:
      - REPORT §7.2 "Channels" row (approval cards that show arguments and support designated approvers); hosts-channels-evals feature bullet "Approval cards that show the tool arguments and support designated approvers"
  - Test Cases to Write:
    - `approval_card_shows_redacted_arguments`: a `shell` call with `{ command: "ls", token: "<secret>" }` shows `ls` and `[REDACTED]`. Fails today (no arguments).
    - `oversized_arguments_offer_no_allow_control`.
    - `designated_approver_can_approve_and_requester_cannot`.
    - `approval_from_the_wrong_destination_is_rejected`.
    - `decision_names_the_approver_principal` (with plan 254 Task 10).
    - `without_approvers_the_requester_decides_as_today`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — card content, a new option
    - Docs pages to create/edit:
      - `packages/hosts/channels/README.md`: "Approvals" (arguments, size rule, approvers)
      - `docs/host-security.md`: channel approvals
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 6: Per-workspace Slack install
  - Acceptance Criteria:
    - Functional:
      - New export `createSlackInstaller({ clientId, clientSecret, redirectUrl, scopes, stateSecret, installations })` from `@arnilo/prism-hosts/channels/slack` returns a request handler for `GET /slack/install` (redirect to `https://slack.com/oauth/v2/authorize` with a signed, expiring `state`) and `GET /slack/oauth_redirect` (verifies `state`, calls `oauth.v2.access`, stores the result).
      - `SlackInstallationStore` (host-implemented; a memory implementation for tests) has `save({ teamId, enterpriseId?, botUserId, botTokenRef, installedBy, scopes })`, `find(teamId)`, `delete(teamId)`. The installer writes the bot token through the agent's credentials slot (`credentials.store`, with plan 254's principal naming) and saves only the ref.
      - `connectSlack({ installations })` resolves the bot token per team: outbound calls take the team from the destination (`slack.ts:182-186`) and resolve `find(teamId).botTokenRef`, cached for `installationCacheMs` (default 300,000). An event from a team with no installation is denied `unknown_installation` and acknowledged.
      - `app_uninstalled` and `tokens_revoked` events delete the installation and evict the cache.
      - `botToken` and `installations` are mutually exclusive; giving both fails construction.
    - Performance: One store read per team per cache window.
    - Code Quality: The adapter's `api.call(method, body, signal, token)` (`slack.ts:346-360`) takes the per-team token; no second HTTP client.
    - Security: `clientSecret` and `stateSecret` are refs only (literal → `ChannelTokenLiteralError`); `state` is HMAC-SHA256 with a 10-minute expiry and single use; tokens never appear in the store record, events, errors or logs (secret test). The redirect handler accepts only `GET` with `code` and `state` and answers fixed text.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/channels/src/slack.ts:48-80, 182-221, 340-440, 761-830`, `secret-ref.ts`
      - Slack "Installing with OAuth" (`oauth.v2.authorize`, `oauth.v2.access`, `app_uninstalled`, `tokens_revoked`); the executor confirms field names with the find-docs skill
    - Options Considered:
      - Store tokens in the installation store directly — rejected: the credentials slot is where secrets live and are redacted.
      - One connection per workspace — rejected: N sockets and N runtimes for N teams, which the bullet asks to remove.
    - Chosen Approach:
      - An installer handler, a host store of refs, and a per-team token resolver in the existing adapter.
    - API Notes and Examples:
      ```ts
      const installer = createSlackInstaller({ clientId: "env:SLACK_CLIENT_ID", clientSecret: "env:SLACK_CLIENT_SECRET",
        redirectUrl: "https://bot.example.com/slack/oauth_redirect", scopes: ["chat:write", "app_mentions:read"],
        stateSecret: "env:SLACK_STATE_KEY", installations });
      const slack = await connectSlack(agent, { signingSecret: "env:SLACK_SIGNING", installations, authorize });
      ```
    - Files to Create/Edit:
      - `packages/hosts/channels/src/slack-install.ts`: new; `packages/hosts/channels/src/{slack,types}.ts`
      - `packages/hosts/channels/src/__tests__/slack-install.test.ts`: new (fake Slack API)
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`, `packages/hosts/host-builder/data/api.json`, `errors.json`
      - `scripts/limits-inventory.json`, `docs/limits.md` (`installationCacheMs`)
      - `packages/hosts/channels/README.md`, `docs/host-security.md` (OAuth state), `CHANGELOG.md`
    - References:
      - REPORT §7.2 "Channels" row (per-workspace Slack install); hosts-channels-evals feature bullet "Per-workspace install: OAuth distribution and a token-per-team resolver for Slack"
  - Test Cases to Write:
    - `two_teams_get_their_own_bot_tokens` (fake API records the token per call). Fails today (one token).
    - `oauth_state_is_signed_expiring_and_single_use`.
    - `event_from_uninstalled_team_is_denied_and_acknowledged`.
    - `app_uninstalled_deletes_the_installation`.
    - `bot_token_never_appears_in_records_events_or_errors`.
    - `bot_token_and_installations_together_fail_construction`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — new export and options
    - Docs pages to create/edit:
      - `packages/hosts/channels/README.md`: "Installing in many workspaces"
      - `docs/host-security.md`: OAuth state and token storage
      - `docs/limits.md`: regenerated
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 7: Microsoft Teams adapter (`@arnilo/prism-hosts/channels/teams`)
  - Acceptance Criteria:
    - Functional:
      - New subpath `./channels/teams` → `packages/hosts/channels/src/teams/index.ts` exporting `createTeamsAdapter`, `connectTeams`, `parseTeamsActivity`, and their option types. It implements `ChannelAdapter` (`types.ts:375-381`) with `capabilities: { acknowledgement: "deadline", controls: "callback", maxTextCodeUnits: 28_000 }`.
      - **Inbound.** `handleRequest(request)` accepts `POST` Bot Framework activities. It verifies the `Authorization: Bearer` JWT before parsing the body as authority: RS256 signature against the Bot Framework OpenID metadata keys (`https://login.botframework.com/v1/.well-known/openidconfiguration` → `jwks_uri`, cached 24 h, fetched through `pinnedFetch`), issuer `https://api.botframework.com`, audience the bot's app id, `exp`/`nbf` with 5 min skew, key endorsement containing `msteams`, and the `serviceurl` claim equal to the activity's `serviceUrl`. Any failure answers 401 and admits nothing.
      - `message` activities map to `ChannelInboundEvent`: `externalConversationId` = `<tenantId>:<conversation.id>`, `externalActorId` = `<tenantId>:<from.aadObjectId>` (never the display name), `threadId` = the reply chain id, `claims` = `{ platform: "teams", tenantId, conversationType }`. Bot mentions are stripped from the text. `invoke` activities from Adaptive Card `Action.Submit` with a Prism control value map to `approval`.
      - **Outbound.** Replies `POST {serviceUrl}/v3/conversations/{id}/activities` with a client-credentials token (`login.microsoftonline.com/<tenantId>/oauth2/v2.0/token`, scope `https://api.botframework.com/.default`, single-tenant app; cached until 5 min before expiry). `serviceUrl` must be one the inbound JWT vouched for (an allow-set kept per conversation) and must be `https:`; requests go through `pinnedFetch`.
      - Approval controls render as an Adaptive Card (Task 5's content); text uses Teams Markdown through Task 2's renderer (a `teams` renderer is added there).
      - Health and handle boilerplate come from plan 263's adapter kit; 429 and 5xx retry with `Retry-After` capped at 60 s, as plan 263 Task 3 does for Telegram.
      - `connectTeams(agent, { appId, appPassword, tenantId, authorize, ... })`: `appPassword` is a ref only.
    - Performance: JWKS and token cached; one outbound request per chunk.
    - Code Quality: No Bot Framework SDK dependency; JWT verification uses `node:crypto` `createPublicKey({ format: "jwk" })` and `verify("RSA-SHA256")`. Adapter files under 600 lines each.
    - Security: Unsigned, wrongly signed, wrong-audience, expired and mismatched-`serviceUrl` requests are refused; outbound calls never go to a `serviceUrl` an unverified request supplied; secrets never in events/errors/logs.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/channels/src/slack.ts` (the Events API request path as the closest shape), plan 263 Task 10 (`adapter-kit.ts`), `types.ts:39-48, 375-381, 437-443`
      - Bot Framework SDK docs "Verifying tokens from inbound requests" (`/microsoft/botframework-sdk`, read 2026-12-05: OpenID metadata, JWKS, endorsements, `serviceUrl` trust); Bot Connector REST "Authentication" and "Send and receive activities"; Teams "Adaptive Cards actions" (`Action.Submit` → `invoke`). The executor checks current single-tenant requirements with the find-docs skill.
    - Options Considered:
      - Depend on `botbuilder` — rejected: a large dependency tree for two HTTP calls and one JWT check; the other adapters carry no SDKs.
      - A file inside the `./channels` root entry — rejected in Task 1 (c): every host would load it.
      - Multi-tenant bots — rejected: Azure no longer creates multi-tenant bots; single-tenant with `tenantId` is the supported shape.
    - Chosen Approach:
      - A fifth adapter subpath on the shared kit, with verified inbound JWTs and a pinned outbound host set.
    - API Notes and Examples:
      ```ts
      import { connectTeams } from "@arnilo/prism-hosts/channels/teams";
      const teams = await connectTeams(agent, { appId: "env:TEAMS_APP_ID", appPassword: "env:TEAMS_APP_PASSWORD", tenantId: "env:TEAMS_TENANT", authorize });
      Bun.serve({ fetch: (request) => teams.handle(request) as Promise<Response> });
      ```
    - Files to Create/Edit:
      - `packages/hosts/channels/src/teams/{index,adapter,auth,cards,connect}.ts`: new
      - `packages/hosts/channels/src/render.ts` (`teams` renderer)
      - `packages/hosts/channels/src/__tests__/teams.test.ts`, `teams-auth.test.ts`: new (fake JWKS, fake connector)
      - `packages/hosts/package.json` (`exports["./channels/teams"]`; `files` already ships `channels/src`), `scripts/bundles.json` (a `./channels/teams` row, `dir: "channels"`, `kind: "library"`)
      - `scripts/bundles-packed.test.mjs`, `scripts/hosts-bundle.test.mjs` (subpath list, if they enumerate subpaths; tentative — Task 1 (g) names the exact files)
      - `scripts/compat-baseline/arnilo__prism-hosts.txt` (`--update-baseline`, additive), `packages/hosts/host-builder/data/api.json`, `errors.json`
      - `examples/channels-teams.ts`: new (fake connector, mock provider); `examples/README.md`, `scripts/e2e-coverage.json`
      - `packages/hosts/channels/README.md` (a Teams section; the channels README is the subpath family's page), `docs/index.md` (the channels entry names Teams), `docs/host-security.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.2 "Channels" row (Microsoft Teams); hosts-channels-evals feature bullet "New adapters: Microsoft Teams, …"
  - Test Cases to Write:
    - `unsigned_activity_is_refused` (first: a forged activity naming an attacker `serviceUrl`); `wrong_audience_is_refused`; `expired_token_is_refused`; `service_url_claim_mismatch_is_refused`.
    - `message_activity_becomes_an_inbound_event_keyed_by_aad_object_id`.
    - `reply_goes_only_to_a_vouched_service_url`.
    - `adaptive_card_submit_resolves_an_approval`.
    - `retry_after_is_capped`.
    - `app_password_never_appears_in_events_or_errors`.
    - `teams_subpath_is_packed_and_importable`; `examples_demos_run_to_completion_and_emit_no_secret` passes with the new example.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new subpath
    - Docs pages to create/edit:
      - `packages/hosts/channels/README.md`: Teams install, manifest/app registration steps, options, failure behavior
      - `docs/index.md`: the channels entry lists Teams
      - `docs/host-security.md`: Teams JWT and `serviceUrl` trust
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: yes — the channels entry's scope sentence names Teams
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 8: OpenAPI 3.0.x documents and `securitySchemes`
  - Acceptance Criteria:
    - Functional:
      - `compileOpenApiDocument` (`packages/tools/openapi/src/compile.ts:332-344`) accepts `openapi` `3.0.0`–`3.0.4` and `3.1.x`; anything else fails `ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS` with the version in the message.
      - For 3.0 documents, schemas are normalized to JSON Schema 2020-12 before `resolveSchema`: `nullable: true` → `type: [T, "null"]` (or `anyOf` with `{ type: "null" }` when no `type`); boolean `exclusiveMinimum`/`exclusiveMaximum` → numeric forms; `example` dropped from validation; `x-*` keys dropped. 3.0's `requestBody`/`parameters` shapes are the same as 3.1 and need no change. The normalization is a separate pure function with a table test.
      - **`securitySchemes`.** Each compiled operation records its effective security requirements (operation `security`, else document `security`) with the scheme definitions from `components.securitySchemes`: `apiKey` (in `header`/`query`/`cookie` with `name`), `http` (`bearer`, `basic`), `oauth2` and `openIdConnect` (as bearer). `OpenApiCredentialInput` (`types.ts:4-8`) gains `security: readonly { name, type, in?, paramName?, scheme? }[][]` (alternatives of conjunctions).
      - Package config gains per-spec `security: { <schemeName>: "env:…" | "keyring:…" }`. The package's resolver applies the first requirement alternative whose schemes all have a ref: `apiKey` → that header/query/cookie, `http bearer`/`oauth2`/`openIdConnect` → `Authorization: Bearer`, `http basic` → `Authorization: Basic` from a `user:password` secret. An operation whose requirements no configured scheme satisfies is compiled but every call fails `ERR_PRISM_OPENAPI_CREDENTIALS` naming the schemes, unless the document marks it public (`security: []`).
      - `headers` (raw header refs) stays and applies on top; with plan 253's rule both are host-scope only.
    - Performance: Normalization is one pass per schema at setup.
    - Code Quality: Version handling is one function; no 3.0 branch inside `resolveSchema`.
    - Security: Scheme secrets are refs only (literal fails the schema, `x-prism-secret`); a credential goes only to the operation's pinned origin; a resolved value never appears in tool results or errors.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/openapi/src/{compile,config,types,index,execute}.ts` (`compile.ts:332-344` version gate, `:136-179` `resolveSchema`; `index.ts:48-62` header resolver)
      - OpenAPI 3.0.3 and 3.1.0 specifications: Schema Object differences, Security Scheme Object, Security Requirement Object
      - Plans 251 (`OA-S1`), 253 (`OA-S3`), 254 Task 5 (per-call credentials with the tool context), 265 (`OA-1`, `OA-S2`)
    - Options Considered:
      - Convert 3.0 to 3.1 with a library (`@apidevtools/swagger-parser`) — rejected: a dependency that also fetches external refs, which the package refuses.
      - Keep raw `headers` only — rejected: hosts must read each document to learn header names; schemes are what the document declares.
    - Chosen Approach:
      - Normalize 3.0 schemas, carry requirements into the credential input, and map scheme names to refs in config.
    - API Notes and Examples:
      ```jsonc
      { "specs": [{ "id": "billing", "source": "./billing-3.0.json", "baseUrl": "https://api.billing.example",
        "security": { "ApiKeyAuth": "env:BILLING_KEY", "bearerAuth": "keyring:billing-oauth" } }] }
      ```
    - Files to Create/Edit:
      - `packages/tools/openapi/src/{compile,config,types,index,execute,errors}.ts`, `packages/tools/openapi/src/normalize-3-0.ts`: new
      - `packages/tools/openapi/src/__tests__/openapi-3-0.test.ts`, `security-schemes.test.ts`: new; fixtures under `src/__tests__/fixtures/`
      - `scripts/compat-baseline/arnilo__prism-tools.txt` (additive), `packages/hosts/host-builder/data/api.json`, `errors.json`
      - `packages/tools/openapi/README.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.1 "OpenAPI 3.0.x documents (only 3.1 compiles) and `securitySchemes`" (builds on `compile.ts:342`)
  - Test Cases to Write:
    - `openapi_3_0_document_compiles` (first: a petstore 3.0.3 fixture). Fails today with "only OpenAPI 3.1 documents are supported".
    - `nullable_becomes_a_null_type_union`; `boolean_exclusive_bounds_become_numeric`.
    - `api_key_scheme_goes_to_the_declared_header_or_query`.
    - `bearer_and_oauth2_schemes_send_authorization_bearer`.
    - `unsatisfied_requirement_fails_with_named_schemes`; `public_operation_needs_no_credential`.
    - `literal_scheme_secret_fails_config_validation`; `scheme_secret_never_in_tool_result`.
    - `openapi_2_0_is_refused_with_its_version`.
    - Tool conformance (`@arnilo/prism/testing`) passes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — accepted documents, a config field, a credential input field
    - Docs pages to create/edit:
      - `packages/tools/openapi/README.md`: supported versions, `security` config, how requirements are chosen
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 9: OpenAI-compatible host library: `@arnilo/prism-hosts/openai` with Chat Completions and models
  - Acceptance Criteria:
    - Functional:
      - New subpath `./openai` → `packages/hosts/openai/src/index.ts`, `kind: "library"`. `createOpenAIHandler(agent, options)` returns `(request: Request) => Promise<Response>` plus `close()`.
      - `options.authorize({ request, signal })` → `{ principal, ownership? } | false` is **required**; construction without it throws `OpenAIHostConfigError` (`ERR_PRISM_OPENAI_AUTHORIZE_REQUIRED`). Host/Origin gating and body limits use plan 262's `hostOriginGate` and `readBoundedBody`; errors use `hostErrorBody` in the OpenAI error shape `{ error: { message, type, code } }`.
      - `GET /v1/models` lists `options.models` (host-named ids mapped to `ModelRef`s the agent can resolve), default one entry `prism` for the agent's model.
      - `POST /v1/chat/completions`:
        - Accepts `model`, `messages`, `stream`, `stream_options.include_usage`, `max_tokens`/`max_completion_tokens` (narrows the run's output limit), `temperature`, `top_p` (passed only when the host allows, `allowSamplingParams`), `user` (ignored for identity).
        - Refuses with 400 `unsupported_parameter`: `tools`, `tool_choice`, `functions`, `response_format` other than `text` unless Task 1 (d) confirmed structured output maps, `n > 1`, `logprobs`.
        - Role rules: `user` and `assistant` text become run input history; `system`/`developer` are refused unless `allowClientSystem: true` (then sent as a user-visible preface, never replacing the agent's system prompt); `tool` messages are refused. Content parts: `text`, `image_url` with `data:` URLs only (no fetch).
        - Each request opens an ephemeral session (`agent.session({ create: true, ownership })` with a random id, no store write when the host passes `ephemeralStore`), runs `session.stream(messages)`, maps `message.delta` to `chat.completion.chunk` SSE frames through 262's `createSseWriter`, ends with `data: [DONE]`, and closes the session in `finally`.
        - `finish_reason`: `stop` on `run.completed`; `length` on an output limit; a `run.suspended` run (an approval the endpoint cannot show) ends with HTTP 409 `approval_required` (non-streaming) or an error frame (streaming), and the session is aborted.
        - Usage maps to `prompt_tokens`, `completion_tokens`, `total_tokens`, `prompt_tokens_details.cached_tokens`.
      - The agent's own tools run server side under its policies; the client never sees tool calls.
    - Performance: One session per request, closed at the end; concurrency bounded by `maxConcurrentRuns` (default 32, 429 over it).
    - Code Quality: Depends only on `@arnilo/prism` and `@arnilo/prism-hosts/kit`; no OpenAI SDK.
    - Security: `authorize` required; loopback bind by default through the kit gate; client roles cannot inject system or tool messages; error text is fixed with a correlation id; the run's redactor applies to every frame.
  - Approach:
    - Documentation Reviewed:
      - `docs/host.md` (no web handler: confirmed 2026-12-05), `packages/hosts/ag-ui/src/handler.ts` (a request-scoped HTTP host with `authorize`, `:151` denies without it), `packages/hosts/remote/src/serve.ts`, plan 262 Task 2 (kit), plan 247 Task 3 (request-scoped hosts close what they open)
      - `src/contracts-run-state.ts:348-370` (`Session`), `src/models/builtin.ts:24-45` (the outbound shape, for field names)
      - OpenAI API reference: Chat Completions create and streaming chunk object, Models list. The executor checks current field names with the find-docs skill.
    - Options Considered:
      - Extend `remote` with OpenAI routes — rejected: remote is a JSON-RPC protocol with its own sessions and auth; mixing two wire formats in one handler doubles its surface.
      - Put it in the reference host — rejected: it is a protocol host other hosts reuse (`references/prism.md` §1).
      - Accept client `tools` and return tool calls — rejected: the agent runs its own tools; client-side function calling would bypass the agent's policies and is a different product.
    - Chosen Approach:
      - A new host-library subpath built on the host kit, request-scoped sessions, strict role rules.
    - API Notes and Examples:
      ```ts
      import { createOpenAIHandler } from "@arnilo/prism-hosts/openai";
      const handler = createOpenAIHandler(agent, { authorize: ({ request }) => verifyKey(request) });
      Bun.serve({ port: 8080, hostname: "127.0.0.1", fetch: handler });
      // curl -H "Authorization: Bearer $KEY" localhost:8080/v1/chat/completions -d '{"model":"prism","messages":[{"role":"user","content":"hi"}]}'
      ```
    - Files to Create/Edit:
      - `packages/hosts/openai/src/{index,handler,chat,models,wire,errors,limits}.ts`, `packages/hosts/openai/README.md`, `LICENSE`, `bunfig.toml`: new
      - `packages/hosts/openai/src/__tests__/{chat,stream,auth,roles}.test.ts`: new (mock provider)
      - `scripts/bundles.json` (`./openai` row), `packages/hosts/package.json` (`exports`, `files`: `openai/src`, `!openai/src/**/__tests__`, `openai/README.md`; the `test` script's directory list), `packages/hosts/README.md`, `packages/hosts/tsconfig.json` (if it lists subpaths; tentative)
      - `scripts/bundles-packed.test.mjs`, `scripts/hosts-bundle.test.mjs` (tentative, per Task 1 (g))
      - `scripts/compat-baseline/arnilo__prism-hosts.txt` (`--update-baseline`, additive), `packages/hosts/host-builder/data/api.json`, `errors.json`
      - `scripts/limits-inventory.json`, `docs/limits.md` (`maxConcurrentRuns`, body limits)
      - `examples/openai-endpoint.ts`: new; `examples/README.md`, `scripts/e2e-coverage.json`
      - `docs/index.md` (link the new README), `docs/host-security.md` (the endpoint's auth and roles), `docs/host.md` ("building your own host" names it), `CHANGELOG.md`
    - References:
      - REPORT §7.1 "OpenAI-compatible Responses/Chat endpoint as a host library" (`serveAgent`; "confirm `docs/host.md` first" — confirmed absent); hosts-protocol feature bullet "OpenAI-compatible Responses/Chat endpoints"; hosts-protocol HP-S7 (role rules)
  - Test Cases to Write:
    - `chat_completion_returns_the_agent_answer` (non-streaming, mock provider).
    - `streaming_chunks_end_with_done_and_usage`.
    - `construction_without_authorize_throws`; `unauthorized_request_gets_401`.
    - `client_system_and_tool_roles_are_refused`.
    - `client_tools_parameter_is_refused`.
    - `suspended_run_answers_approval_required_and_aborts`.
    - `session_is_closed_after_each_request` (agent open-session count returns to 0).
    - `over_concurrency_answers_429`.
    - `internal_error_text_is_not_sent`.
    - `openai_subpath_is_packed_and_importable`; `examples_demos_run_to_completion_and_emit_no_secret` passes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new host library
    - Docs pages to create/edit:
      - `packages/hosts/openai/README.md`: new, package page structure (endpoints, options table, roles, approvals, cost and failure behavior)
      - `docs/index.md`: one link under host libraries
      - `docs/host-security.md`, `docs/host.md`, `docs/limits.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: yes — the new `@arnilo/prism-hosts/openai` entry
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 10: OpenAI-compatible Responses endpoint with stored conversations
  - Acceptance Criteria:
    - Functional:
      - `POST /v1/responses` accepts `model`, `input` (string or message items with `input_text`/`input_image` data URLs), `instructions` (refused unless `allowClientSystem`), `previous_response_id`, `store` (default `false` here; `true` needs `options.store: true`), `stream`, `max_output_tokens`.
      - With `store: true`, a response id is `resp_<sessionId>_<runId>` encoded and HMAC-tagged with a host key (`responseIdKey`, ref only). `previous_response_id` resolves to the session in the caller's ownership scope (from `authorize`, else plan 247 Task 7's principal-derived scope) using plan 262's session registry; another principal's id answers 404 `not_found`. Without `store`, each call is ephemeral as in Task 9.
      - `GET /v1/responses/{id}` returns a stored response's output for its owner; `DELETE /v1/responses/{id}` closes the handle and, when the host allows deletion, deletes the session through the store's scoped delete (plan 241 Task 8).
      - Streaming emits `response.created`, `response.output_text.delta`, `response.output_text.done`, `response.completed` (or `response.failed`, `response.incomplete` with `reason: "max_output_tokens"`), with sequence numbers.
      - A suspended run ends the response with status `incomplete` and `incomplete_details.reason: "approval_required"` plus a Prism extension field `prism.pending` (approval ids and tool names, no arguments); `POST /v1/responses` with `previous_response_id` and a `prism_decisions` input item resumes it through `session.resume`, accepting only the caller's own pending ids.
    - Performance: Stored sessions are bounded by the registry (`idleSessionMs`, `maxOpenSessions`, `maxSessionsPerPrincipal`).
    - Code Quality: Shares the Task 9 handler, auth and SSE writer; one wire module per endpoint.
    - Security: Response ids are unguessable and bound to the owner; decisions accepted only for the caller's pending ids; no arguments in the pending extension (the host shows those through its own surface).
  - Approach:
    - Documentation Reviewed:
      - Task 9 files; plan 262 Tasks 3–4 (registry, `pendingSuspensionOf`); plan 247 Task 7
      - OpenAI API reference: Responses create, retrieve, delete, streaming events. The executor checks event names with the find-docs skill.
    - Options Considered:
      - Store responses in a new table — rejected: a stored response is a session; the session store already scopes and deletes it.
      - Default `store: true` like OpenAI — rejected: it writes a session per call; the handler defaults to no writes and states the trade-off.
    - Chosen Approach:
      - Map response ids onto owner-scoped sessions, ephemeral by default.
    - API Notes and Examples:
      ```ts
      createOpenAIHandler(agent, { authorize, store: true, responseIdKey: "env:RESPONSE_ID_KEY" });
      // POST /v1/responses { "input": "continue", "previous_response_id": "resp_…", "store": true }
      ```
    - Files to Create/Edit:
      - `packages/hosts/openai/src/{responses,response-id,handler,wire}.ts`
      - `packages/hosts/openai/src/__tests__/{responses,responses-stream,responses-ownership}.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`, `packages/hosts/host-builder/data/api.json`, `errors.json`
      - `examples/openai-endpoint.ts` (a stored follow-up)
      - `packages/hosts/openai/README.md` (cost: one session per stored conversation), `CHANGELOG.md`
    - References:
      - REPORT §7.1 "OpenAI-compatible Responses/Chat endpoint"; hosts-protocol feature bullet "OpenAI-compatible Responses/Chat endpoints"
  - Test Cases to Write:
    - `previous_response_id_continues_the_same_session`.
    - `another_principal_cannot_use_a_response_id` (404).
    - `tampered_response_id_is_refused`.
    - `ephemeral_by_default_writes_no_session`.
    - `streaming_events_are_ordered_and_numbered`.
    - `suspended_run_is_incomplete_and_resumes_with_decisions`.
    - `delete_closes_and_deletes_when_allowed`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new endpoint
    - Docs pages to create/edit:
      - `packages/hosts/openai/README.md`: Responses, storage default and cost, approvals extension
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 11: `connectA2A` verifies card signatures against pinned keys
  - Acceptance Criteria:
    - Functional:
      - `ConnectA2AOptions` (`a2a/src/connect.ts:32-49`) gains `trustedKeys?: readonly { kid: string; jwk: JsonWebKey }[]` (EC P-256 public keys) and `requireSignedCard?: boolean` (default `true` when `trustedKeys` is set, else `false`).
      - New `verifyAgentCard(card, trustedKeys)` in `card.ts`: for each `signatures[]` entry, decode the protected header, require `alg: "ES256"` and a `kid` in `trustedKeys`, rebuild the payload as the RFC 8785 canonical card without `signatures` (the same `canonicalJson` `signAgentCard` uses, `card.ts:146-161`), and verify with `node:crypto` (`dsaEncoding: "ieee-p1363"`). One valid signature from a trusted key passes. A `jku`/`x5u` header is never fetched.
      - `readPeerCard` (`card.ts:176-208`) calls it: with `requireSignedCard`, an unsigned card, an unknown `kid`, a non-ES256 `alg`, or a bad signature fails `A2AClientError` code `a2a_card_signature`; without trusted keys, signatures are not checked and `inspect()` notes `card signature not verified`.
      - Re-fetches of the card (if any after plan 262 Task 9) apply the same check.
      - **Scenario (`HP-S8`, read).** `serveA2A` signs its card with ES256 (`serve.ts:140-150`); a man-in-the-middle or a compromised host serving a modified card (another endpoint on an allowed origin, other skills) is accepted by `connectA2A` today because `readPeerCard` never looks at `signatures`, although `docs/host-security.md:221` says "Pin ES256 card keys". After: with `trustedKeys`, the modified card fails `a2a_card_signature` and no request is sent.
    - Performance: One verification per card fetch.
    - Code Quality: Signing and verifying share the canonicalization and header encoding in `card.ts`.
    - Security: Fails closed when keys are pinned; never auto-fetches keys.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/a2a/src/card.ts:36-40, 146-208`, `connect.ts:32-49, 245-268`, `serve.ts:71-74, 140-150`; `docs/host-security.md:216-222`
      - A2A 1.0.1 "Agent Card signing" (JWS detached, RFC 8785 canonicalization); RFC 7515, RFC 7518 (ES256)
    - Options Considered:
      - Fetch keys from a `jku` URL — rejected: the docs forbid auto-fetching untrusted `jku`; keys are pinned by the host.
      - Verify always and fail on unsigned cards — rejected: most peers do not sign today; failing closed only when the host pins keys keeps existing deployments working and gives the secure mode.
    - Chosen Approach:
      - Verify against host-pinned keys, required when keys are given.
    - API Notes and Examples:
      ```ts
      await connectA2A("https://peer.example/.well-known/agent-card.json", { token: "env:PEER_TOKEN",
        trustedKeys: [{ kid: "peer-2026", jwk: { kty: "EC", crv: "P-256", x: "…", y: "…" } }] });
      ```
    - Files to Create/Edit:
      - `packages/hosts/a2a/src/{card,connect,errors,index}.ts`
      - `packages/hosts/a2a/src/__tests__/card-signature.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-hosts.txt` (additive), `packages/hosts/host-builder/data/api.json`, `errors.json`
      - `packages/hosts/a2a/README.md`, `docs/host-security.md:221` (say how to pin), `CHANGELOG.md`
    - References:
      - hosts-protocol HP-S8; REPORT §7.2 "A2A" row (card signature verification)
  - Test Cases to Write:
    - `modified_signed_card_is_refused_with_pinned_keys` (the scenario, first). Fails today (accepted).
    - `card_signed_by_serve_a2a_verifies` (round trip with `signAgentCard`).
    - `unsigned_card_is_refused_when_keys_are_pinned`; `unknown_kid_is_refused`; `non_es256_alg_is_refused`.
    - `jku_header_is_never_fetched` (fetch spy).
    - `without_trusted_keys_the_card_is_accepted_and_noted`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — new options, a new error code
    - Docs pages to create/edit:
      - `packages/hosts/a2a/README.md`: verifying a peer's card
      - `docs/host-security.md`: how to pin keys
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 12: A2A `ListTasks` and replay on resubscribe
  - Acceptance Criteria:
    - Functional:
      - `ListTasks` (`serve.ts:647-648`) returns the caller's tasks: those in the task registry with the caller's `principalKey`, plus, when `contextId` is given, a suspended task recovered from that context's session (the path `lookup` uses, `serve.ts:245-261`). Filters `contextId`, `status`; paging by `pageSize` (default 50, max 100) and an opaque, HMAC-tagged `pageToken`; ordered by last update, newest first. `historyLength` and `includeArtifacts` follow `GetTask`'s rules.
      - Tasks of other principals are never listed; an empty list and an unknown `contextId` look the same.
      - The README states that tasks evicted from the in-memory registry and not suspended are not listed; durable task listing is the durable registry feature, not this task.
      - **Resubscribe replay.** Each task keeps a bounded ring of its last `replayFrames` (default 64) status/artifact frames with sequence numbers; `SubscribeToTask` replays the frames after the client's last seen sequence (`params.metadata.prismLastSequence`, a Prism extension declared on the card) before live frames. A gap larger than the ring sends the current task snapshot first.
      - The card's `ListTasks` support is reflected in the README's method table (`README.md:85`).
    - Performance: Listing is O(registry size) bounded by `maxTasks`; the ring costs at most `replayFrames` frames per task.
    - Code Quality: Lives in plan 262 Task 9's `registry.ts`/`transport.ts`; no new closure in `serve.ts`.
    - Security: Owner check on every listed task (`principalKey` and the ownership scope); page tokens are tagged so a client cannot page another principal's cursor.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/a2a/src/serve.ts:200-270, 610-660`, `README.md:80-90`; plan 262 Task 9; plan 247 Task 7
      - A2A 1.0.1 `ListTasks` (`/a2aproject/a2a` v1.0.1, read 2026-12-05: `contextId`, `status`, `pageSize`, `pageToken`)
    - Options Considered:
      - Answer only from the registry — rejected: a suspended task evicted from memory is still the caller's open work, and `lookup` already recovers it per context.
    - Chosen Approach:
      - Registry plus per-context recovery, owner-filtered and paged; a small replay ring.
    - API Notes and Examples:
      ```json
      { "jsonrpc": "2.0", "id": 3, "method": "ListTasks", "params": { "contextId": "ctx-1", "status": "TASK_STATE_INPUT_REQUIRED", "pageSize": 20 } }
      ```
    - Files to Create/Edit:
      - `packages/hosts/a2a/src/{registry,transport,codec,limits,card}.ts` (names after plan 262 Task 9)
      - `packages/hosts/a2a/src/__tests__/list-tasks.test.ts`, `resubscribe-replay.test.ts`: new
      - `scripts/limits-inventory.json`, `docs/limits.md` (`replayFrames`)
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`, `packages/hosts/host-builder/data/api.json`
      - `packages/hosts/a2a/README.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.2 "A2A" row (`ListTasks`); hosts-protocol feature bullet "A2A: … `ListTasks`, … replay for resubscribe"
  - Test Cases to Write:
    - `list_tasks_returns_only_the_callers_tasks` (two principals). Fails today (`unsupportedOperation`).
    - `list_tasks_includes_a_suspended_task_recovered_by_context`.
    - `page_token_of_another_principal_is_refused`.
    - `resubscribe_replays_missed_frames_in_order`.
    - `gap_larger_than_the_ring_sends_a_snapshot_first`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a method now supported; a limit
    - Docs pages to create/edit:
      - `packages/hosts/a2a/README.md`: method table, listing scope, replay
      - `docs/limits.md`: regenerated
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 13: A2A push notifications
  - Acceptance Criteria:
    - Functional:
      - `serveA2A` option `push?: { enabled: true; signingKey: string /* ref */; allowHosts?: readonly string[]; maxConfigsPerTask?: number; pushMaxAttempts?: number; pushTimeoutMs?: number }`. With it, the served card declares `capabilities.pushNotifications: true` (`card.ts:105, 113` change from refusing to reflecting the option); without it, behavior is unchanged (`-32003`).
      - Accepted: `configuration.taskPushNotificationConfig` on `SendMessage`/`SendStreamingMessage` (`codec.ts:150-156`), and `CreateTaskPushNotificationConfig`, `GetTaskPushNotificationConfig`, `ListTaskPushNotificationConfigs`, `DeleteTaskPushNotificationConfig` (`serve.ts:649-653`), each owner-checked against the task.
      - A config's `url` must be `https:` (loopback `http:` only with `allowLoopback`), with no credentials or fragment, and, when `allowHosts` is set, a listed host. It is validated at registration and again on every delivery through `pinnedFetch` (DNS-pinned, redirect-free, private addresses refused).
      - On each task state change and terminal artifact, the server POSTs the task snapshot (`StreamResponse` shape) with headers: the config's `authentication` (`scheme`, `credentials`) as `Authorization` when given, the config's `token` as `X-A2A-Notification-Token`, and `X-Prism-Signature: t=<unix>,v1=<hex HMAC-SHA256(signingKey, t + "." + body)>`, plus an event id for deduplication.
      - Delivery retries up to `pushMaxAttempts` (default 3) with exponential backoff on network errors, 429 and 5xx, each bounded by `pushTimeoutMs` (default 10,000); 4xx other than 429 stops. Deliveries run off the task's pump and never block it; at most `maxConcurrentPushes` (default 16) in flight per handler.
      - Config credentials are stored in memory only, never returned by `Get`/`List` (they return `url` and `id`), never logged; configs are removed when the task is evicted or terminal plus a 5-minute grace.
      - Export `verifyA2APushSignature(header, body, key, { toleranceSeconds = 300 })` for receivers.
    - Performance: One request per state change per config plus bounded retries; bounded concurrency.
    - Code Quality: The push sender is its own module, fed by the task runner's state-change callback (plan 262 Task 9).
    - Security: SSRF guard on every attempt; signed payloads; webhook credentials never echoed; a principal cannot register a push config on another's task; the signing key is a ref.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/a2a/src/{card,codec,serve,errors}.ts`; `docs/host-security.md:221-222` ("Push delivery remains host-owned: validate every attempt/redirect against SSRF/rebinding policy, cap retries/time/output, authenticate webhook payloads, deduplicate event IDs, and keep token/auth credentials out of configs returned over A2A")
      - A2A 1.0.1 push notifications (`/a2aproject/a2a` v1.0.1, read 2026-12-05: `taskPushNotificationConfig { url, authentication { scheme, credentials } }`); `@arnilo/prism/net` `pinnedFetch`
    - Options Considered:
      - Leave push to the host — rejected: the review and the docs both list the same rules every host would re-implement; one implementation that follows them is safer.
      - Only the spec's bearer `authentication` — rejected: a bearer proves who sent nothing about the body; the HMAC header lets receivers check integrity and freshness.
    - Chosen Approach:
      - Opt-in, SSRF-guarded, signed, bounded push delivery that follows `docs/host-security.md`.
    - API Notes and Examples:
      ```ts
      serveA2A(agent, { card, authorize, push: { enabled: true, signingKey: "env:A2A_PUSH_KEY", allowHosts: ["hooks.partner.example"] } });
      ```
    - Files to Create/Edit:
      - `packages/hosts/a2a/src/push.ts`: new; `packages/hosts/a2a/src/{card,codec,serve,transport,task-runner,errors,limits,index}.ts`
      - `packages/hosts/a2a/src/__tests__/push.test.ts`: new (local HTTPS fake receiver, loopback allowed in tests)
      - `scripts/limits-inventory.json`, `docs/limits.md`
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`, `packages/hosts/host-builder/data/api.json`, `errors.json`
      - `packages/hosts/a2a/README.md` (push section with the cost per state change), `docs/host-security.md` (push is now implemented; the rules it follows), `CHANGELOG.md`
    - References:
      - REPORT §7.2 "A2A" row (push notifications over `pinnedFetch` with HMAC); hosts-protocol feature bullet "A2A: push notifications over `pinnedFetch` with HMAC"
  - Test Cases to Write:
    - `push_config_receives_signed_state_changes` (receiver verifies with `verifyA2APushSignature`).
    - `private_address_push_url_is_refused_at_registration_and_delivery` (DNS rebinding fake resolver).
    - `push_credentials_are_never_returned_or_logged`.
    - `another_principal_cannot_register_on_a_task`.
    - `delivery_retries_are_bounded_and_do_not_block_the_task`.
    - `without_push_option_configs_are_refused_as_today`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — push support, new options and export
    - Docs pages to create/edit:
      - `packages/hosts/a2a/README.md`: push notifications, signature verification for receivers, cost
      - `docs/host-security.md`: push paragraph updated
      - `docs/limits.md`: regenerated
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 14: Google Chat adapter (`@arnilo/prism-hosts/channels/google-chat`)
  - Acceptance Criteria:
    - Functional:
      - **Precondition.** Task 7 is done: Teams was built on plan 263's adapter kit with no kit change left open. If Teams needed kit changes, they landed in Task 7 and this task uses them as is.
      - New subpath `./channels/google-chat` → `packages/hosts/channels/src/google-chat/index.ts` exporting `createGoogleChatAdapter`, `connectGoogleChat`, `parseGoogleChatEvent`. `capabilities: { acknowledgement: "deadline", controls: "callback", maxTextCodeUnits: 4_000 }`.
      - **Inbound.** `handleRequest` accepts HTTP-endpoint interaction events. It verifies the `Authorization: Bearer` JWT first: RS256 against the `chat@system.gserviceaccount.com` certificates (fetched through `pinnedFetch`, cached for their `max-age`), issuer `chat@system.gserviceaccount.com`, audience the host's project number, `exp` with 5 min skew. Failure answers 401 and admits nothing.
      - `MESSAGE` events map to `ChannelInboundEvent`: `externalConversationId` = `space.name`, `externalActorId` = `user.name` (`users/<id>`, never the display name), `threadId` = `thread.name`, `claims` = `{ platform: "google-chat", spaceType, domainId? }`. `CARD_CLICKED` events with a Prism control value map to `approval`. Bot mentions are stripped from the text (`argumentText`).
      - **Outbound.** `spaces.messages.create` (`https://chat.googleapis.com/v1/{space}/messages`, `messageReplyOption: REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD`) with a service-account access token (JWT-bearer grant, scope `https://www.googleapis.com/auth/chat.bot`, cached until 5 min before expiry). Approval cards render as Cards v2 buttons (Task 5's content); text through Task 2's renderer (a `google-chat` renderer: `*bold*`, `_italic_`, backticks, `<url|label>`).
      - 429/5xx retry with `Retry-After` capped at 60 s; health through the adapter kit's state machine.
      - `connectGoogleChat(agent, { projectNumber, serviceAccountKey /* ref to the JSON key */, authorize, ... })`.
    - Performance: Certificates and the token cached; one request per chunk.
    - Code Quality: No Google SDK dependency; JWT verify and sign with `node:crypto`. Files under 600 lines each.
    - Security: Unsigned, wrong-audience and expired events are refused; the service-account key is a ref and never appears in events, errors or logs; outbound only to `chat.googleapis.com`.
  - Approach:
    - Documentation Reviewed:
      - Task 7's Teams adapter (the shape to follow); plan 263 Task 10 (`adapter-kit.ts`); `packages/hosts/channels/src/types.ts:39-48, 375-381`
      - Google Chat API: "Verify requests from Google Chat", interaction event object, `spaces.messages.create`, Cards v2, service-account authentication. The executor checks each with the find-docs skill.
    - Options Considered:
      - Pub/Sub delivery instead of the HTTP endpoint — rejected for this task: it needs a Pub/Sub client; the HTTP endpoint matches the other webhook adapters. Recorded in the README as not supported.
      - `googleapis` SDK — rejected: a large dependency for two HTTP calls and one JWT check.
    - Chosen Approach:
      - A sixth adapter subpath on the kit, verified inbound JWTs, service-account outbound auth.
    - API Notes and Examples:
      ```ts
      import { connectGoogleChat } from "@arnilo/prism-hosts/channels/google-chat";
      const chat = await connectGoogleChat(agent, { projectNumber: "1234567890", serviceAccountKey: "keyring:gchat-sa", authorize });
      ```
    - Files to Create/Edit:
      - `packages/hosts/channels/src/google-chat/{index,adapter,auth,cards,connect}.ts`: new; `packages/hosts/channels/src/render.ts` (`google-chat` renderer)
      - `packages/hosts/channels/src/__tests__/google-chat.test.ts`, `google-chat-auth.test.ts`: new (fake certificates, fake Chat API)
      - `packages/hosts/package.json` (`exports["./channels/google-chat"]`), `scripts/bundles.json` (row, `dir: "channels"`, `kind: "library"`), the bundle tests Task 1 (g) names
      - `scripts/compat-baseline/arnilo__prism-hosts.txt` (`--update-baseline`, additive), `packages/hosts/host-builder/data/api.json`, `errors.json`
      - `examples/channels-google-chat.ts`: new (fake API, mock provider); `examples/README.md`, `scripts/e2e-coverage.json`
      - `packages/hosts/channels/README.md` (Google Chat section), `docs/index.md` (channels entry), `docs/host-security.md`, `CHANGELOG.md`
    - References:
      - hosts-channels-evals feature bullet "New adapters: Microsoft Teams, Google Chat, WhatsApp/Twilio, email, web widget"
  - Test Cases to Write:
    - `unsigned_google_chat_event_is_refused` (first); `wrong_audience_is_refused`; `expired_token_is_refused`.
    - `message_event_becomes_an_inbound_event_keyed_by_user_name`.
    - `reply_goes_to_the_thread`.
    - `card_click_resolves_an_approval`.
    - `service_account_key_never_appears_in_events_or_errors`.
    - `google_chat_subpath_is_packed_and_importable`; `examples_demos_run_to_completion_and_emit_no_secret` passes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new subpath
    - Docs pages to create/edit:
      - `packages/hosts/channels/README.md`: Google Chat setup (app configuration, project number), options, failure behavior
      - `docs/index.md`: the channels entry lists Google Chat
      - `docs/host-security.md`: Google Chat request verification
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: yes — the channels entry's scope sentence names Google Chat
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 15: WhatsApp and SMS through Twilio (`@arnilo/prism-hosts/channels/twilio`)
  - Acceptance Criteria:
    - Functional:
      - **Precondition.** Task 7 is done (as Task 14).
      - New subpath `./channels/twilio` → `packages/hosts/channels/src/twilio/index.ts` exporting `createTwilioAdapter`, `connectTwilio`, `parseTwilioWebhook`. `capabilities: { acknowledgement: "deadline", controls: "command", maxTextCodeUnits: 1_600 }`. One adapter serves WhatsApp (`whatsapp:+…` addresses) and SMS; `channels: ("whatsapp" | "sms")[]` selects which are admitted.
      - **Inbound.** `handleRequest` accepts Twilio's form-encoded webhook. It verifies `X-Twilio-Signature` first: HMAC-SHA1, keyed by the auth token, over the host-configured public webhook URL plus the sorted POST parameters, compared in constant time. A missing or wrong signature answers 403 and admits nothing. The URL is host config (`webhookUrl`), never rebuilt from request headers.
      - Messages map to `ChannelInboundEvent`: `externalConversationId` = `<channel>:<From>`, `externalActorId` = the same (a phone number is the identity Twilio gives; the host's `authorize` maps it), `eventId` = `MessageSid`, `claims` = `{ platform: "twilio", channel, waId? }`. Media (`NumMedia`, `MediaUrlN`) becomes attachment refs fetched only after authorization through `pinnedFetch` with Basic auth to `api.twilio.com` media hosts.
      - **Outbound.** `POST https://api.twilio.com/2010-04-01/Accounts/{AccountSid}/Messages.json` (`From` = the host's sender, `To`, `Body`), Basic auth with the account SID and auth token (or an API key pair). Approvals use command controls (`/approve <token>`, `/deny <token>`) as Signal does.
      - **WhatsApp session window.** A freeform WhatsApp reply outside the 24-hour customer-service window fails at Twilio (error 63016). `notify` to WhatsApp therefore needs a host template (`notifyTemplate: { contentSid, variables(text) }`); without one, `notify` returns `rejected` with reason `outside_session_window` when the last inbound message is older than 24 h. A reply to an inbound message is always inside the window.
      - Twilio 429 and 5xx retry with backoff capped at 60 s; delivery status callbacks (`StatusCallback`) are verified like inbound webhooks and mark a reply `delivery_failed` on `failed`/`undelivered`.
    - Performance: One request per chunk; at most 10 chunks per reply (the README states the per-message cost).
    - Code Quality: No `twilio` SDK; form encoding and the signature check are local. Files under 600 lines each.
    - Security: Signature-verified ingress; the auth token is a ref; media fetched only from Twilio media hosts after authorization; phone numbers in logs and audit records are hashed (Task 4's `auditKey`).
  - Approach:
    - Documentation Reviewed:
      - Task 7; `packages/hosts/channels/src/signal.ts` (command controls, phone-number actors), plan 263 Task 2 (media only after authorization), Task 10 (kit)
      - Twilio "Webhooks security" (signature), Messages resource, WhatsApp 24-hour session and templates (Content API), status callbacks. The executor checks each with the find-docs skill.
    - Options Considered:
      - Meta's WhatsApp Cloud API directly — rejected for this task: the bullet names Twilio, and Twilio also gives SMS; a Cloud API adapter can follow the same kit later.
      - Interactive WhatsApp buttons for approvals — rejected: they need pre-approved content templates per button set; command controls work in both WhatsApp and SMS.
    - Chosen Approach:
      - One Twilio adapter for WhatsApp and SMS with verified webhooks and an explicit session-window rule.
    - API Notes and Examples:
      ```ts
      import { connectTwilio } from "@arnilo/prism-hosts/channels/twilio";
      const wa = await connectTwilio(agent, { accountSid: "env:TWILIO_SID", authToken: "env:TWILIO_TOKEN",
        from: "whatsapp:+15551234567", webhookUrl: "https://bot.example.com/twilio", channels: ["whatsapp"], authorize });
      ```
    - Files to Create/Edit:
      - `packages/hosts/channels/src/twilio/{index,adapter,signature,media,connect}.ts`: new
      - `packages/hosts/channels/src/__tests__/twilio.test.ts`, `twilio-signature.test.ts`: new (fake Twilio API)
      - `packages/hosts/package.json` (`exports["./channels/twilio"]`), `scripts/bundles.json` (row), the bundle tests Task 1 (g) names
      - `scripts/compat-baseline/arnilo__prism-hosts.txt` (additive), `packages/hosts/host-builder/data/api.json`, `errors.json`
      - `scripts/limits-inventory.json`, `docs/limits.md` (chunks per reply)
      - `examples/channels-twilio.ts`: new; `examples/README.md`, `scripts/e2e-coverage.json`
      - `packages/hosts/channels/README.md` (Twilio section with per-message cost), `docs/index.md`, `docs/host-security.md`, `CHANGELOG.md`
    - References:
      - hosts-channels-evals feature bullet "New adapters: … WhatsApp/Twilio …"
  - Test Cases to Write:
    - `twilio_webhook_without_valid_signature_is_refused` (first); `signature_uses_the_configured_url_not_the_host_header`.
    - `whatsapp_message_becomes_an_inbound_event`.
    - `media_is_fetched_only_after_authorization_and_only_from_twilio`.
    - `whatsapp_notify_outside_the_window_needs_a_template`.
    - `command_controls_resolve_an_approval`.
    - `failed_status_callback_marks_delivery_failed`.
    - `auth_token_never_appears_in_events_or_errors`.
    - `twilio_subpath_is_packed_and_importable`; `examples_demos_run_to_completion_and_emit_no_secret` passes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new subpath
    - Docs pages to create/edit:
      - `packages/hosts/channels/README.md`: Twilio setup, session window, cost per message
      - `docs/index.md`: the channels entry lists WhatsApp/SMS through Twilio
      - `docs/host-security.md`: Twilio signature verification
      - `docs/limits.md`: regenerated
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: yes — the channels entry's scope sentence names Twilio
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 16: Email adapter (`@arnilo/prism-hosts/channels/email`)
  - Acceptance Criteria:
    - Functional:
      - **Precondition.** Task 7 is done (as Task 14).
      - New subpath `./channels/email` → `packages/hosts/channels/src/email/index.ts` exporting `createEmailAdapter`, `connectEmail`, `parseEmail`, `smtpTransport`. `capabilities: { acknowledgement: "none", controls: "command", maxTextCodeUnits: 100_000 }`.
      - **Inbound.** `handle({ raw, authenticated })`: the host hands one RFC 5322 message (from an inbound-parse webhook, SES, or its own IMAP poller) with the receiving MTA's verdict. The adapter admits a message only when `authenticated.dmarc === "pass"` (or `spf`/`dkim` pass aligned with `From`, per host option `requireAuth: "dmarc" | "dkim_or_spf_aligned"`, default `"dmarc"`); otherwise it is denied `unauthenticated_sender`. An `Authentication-Results` header is read only when the host names its own `trustedAuthservId`; headers from other hops are ignored.
      - Parsing: MIME multipart, quoted-printable, base64 and charset decoding through `postal-mime` (a new dependency of `@arnilo/prism-hosts`, imported only by this subpath); text/plain preferred, else text/html converted to text without fetching anything. Quoted reply history and signatures are stripped (`>` lines and the `On … wrote:` marker). Bounded by `maxInputBytes` (raw) and the runtime's input cap (text).
      - Mapping: `externalActorId` = the lower-cased `From` address, `externalConversationId` = the thread root `Message-ID` (from `References`, else `In-Reply-To`, else its own), `eventId` = `Message-ID`, `threadId` unset. Attachments become refs available to `fetchAttachment` from the parsed bytes, after authorization.
      - **Outbound.** Replies are MIME messages with `In-Reply-To`, `References`, `Subject: Re: …`, `Auto-Submitted: auto-replied`, text/plain and text/html parts (Task 2's renderer gains an `email` HTML renderer with the same escaping). They go to a host `transport.send(mime, envelope)`. `smtpTransport({ host, port: 587, user, password /* ref */ })` is shipped: STARTTLS required, AUTH PLAIN, one connection per send, a 30 s timeout. A reply is one mail (no chunking).
      - Loops: messages with `Auto-Submitted` other than `no`, `Precedence: bulk|list|junk`, or from the adapter's own address are dropped; at most `maxRepliesPerSenderPerHour` (default 20) replies per address.
      - Approvals use command controls (`/approve <token>` in the reply body's first line).
    - Performance: Parsing linear in message size; one SMTP session per reply.
    - Code Quality: The SMTP client is the only network code and is under 300 lines; parsing is the dependency's.
    - Security: No admission without sender authentication; the SMTP password is a ref; HTML is never rendered or fetched; reply loops bounded; addresses hashed in audit records.
  - Approach:
    - Documentation Reviewed:
      - Task 7; `packages/hosts/channels/src/signal.ts` (command controls); plan 263 Task 2 (media after authorization)
      - RFC 5322, RFC 2045–2047, RFC 3834 (`Auto-Submitted`), RFC 8601 (`Authentication-Results`), RFC 6409 (submission on 587), RFC 3207 (STARTTLS); `postal-mime` API (checked with the find-docs skill, version pinned)
    - Options Considered:
      - A built-in IMAP poller — rejected: an IMAP client is a large surface; hosts already receive mail through providers' inbound hooks or their own poller, and hand the raw message over.
      - Trust any `Authentication-Results` header — rejected: a sender can forge one; only the host's own MTA id counts.
      - Hand-written MIME parsing — rejected: charsets and nested multiparts are a common source of bugs; `postal-mime` has no dependencies and loads only with this subpath.
    - Chosen Approach:
      - Host-delivered raw mail with an authentication verdict, a parsed and stripped body, threaded MIME replies through a host or SMTP transport.
    - API Notes and Examples:
      ```ts
      import { connectEmail, smtpTransport } from "@arnilo/prism-hosts/channels/email";
      const mail = await connectEmail(agent, { address: "agent@example.com", trustedAuthservId: "mx.example.com",
        transport: smtpTransport({ host: "smtp.example.com", user: "agent@example.com", password: "env:SMTP_PASSWORD" }), authorize });
      await mail.handle({ raw, authenticated: { dmarc: "pass" } });
      ```
    - Files to Create/Edit:
      - `packages/hosts/channels/src/email/{index,adapter,parse,strip,mime,smtp,connect}.ts`: new; `packages/hosts/channels/src/render.ts` (`email` renderer)
      - `packages/hosts/channels/src/__tests__/email.test.ts`, `email-smtp.test.ts` (local fake SMTP server), `email-loops.test.ts`: new; fixtures `__tests__/fixtures/email/*.eml`
      - `packages/hosts/package.json` (`exports["./channels/email"]`, `dependencies["postal-mime"]`), root `bun.lock` (`bun install`), `scripts/bundles.json` (row), the bundle tests Task 1 (g) names
      - `scripts/compat-baseline/arnilo__prism-hosts.txt` (additive), `packages/hosts/host-builder/data/api.json`, `errors.json`
      - `scripts/limits-inventory.json`, `docs/limits.md` (`maxRepliesPerSenderPerHour`)
      - `examples/channels-email.ts`: new (fake transport); `examples/README.md`, `scripts/e2e-coverage.json`
      - `packages/hosts/channels/README.md` (email section, loop rules), `packages/hosts/README.md` (dependency table), `docs/index.md`, `docs/host-security.md`, `CHANGELOG.md`
    - References:
      - hosts-channels-evals feature bullet "New adapters: … email …"
  - Test Cases to Write:
    - `unauthenticated_sender_is_denied` (first: a forged `From` with `dmarc: "fail"`).
    - `foreign_authentication_results_header_is_ignored`.
    - `quoted_history_and_signature_are_stripped`.
    - `reply_threads_with_in_reply_to_and_references`.
    - `auto_submitted_and_bulk_mail_is_dropped`; `reply_rate_per_sender_is_bounded`.
    - `smtp_transport_requires_starttls` (fake server without STARTTLS → error).
    - `postal_mime_is_not_loaded_by_other_channel_subpaths` (load-cost check).
    - `smtp_password_never_appears_in_events_or_errors`.
    - `email_subpath_is_packed_and_importable`; `examples_demos_run_to_completion_and_emit_no_secret` passes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new subpath and a bundle dependency
    - Docs pages to create/edit:
      - `packages/hosts/channels/README.md`: email setup, authentication verdicts, loop rules, transports
      - `packages/hosts/README.md`: `postal-mime` in the dependency table
      - `docs/index.md`, `docs/host-security.md`, `docs/limits.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: yes — the channels entry's scope sentence names email
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 17: Web chat widget — decide whether AG-UI covers it, and build it only if not
  - Acceptance Criteria:
    - Functional:
      - **Precondition.** Task 7 is done (as Task 14).
      - **Decision first (recorded in the task note before any code).** The question is whether a host can embed a chat on a web page today with no new Prism code. The note checks `createAgUiHandler` (`packages/hosts/ag-ui/src/handler.ts:129`, authenticated AG-UI over HTTP and SSE) and `@arnilo/prism-hosts/ag-ui/renderer` (`packages/hosts/ag-ui/src/renderer/index.ts`, which renders A2UI surfaces only). It answers three questions:
        - (a) Does any shipped client render a message list with streaming text, an input box, and approval interrupts?
        - (b) Does the AG-UI handler serve browser clients safely: CORS or same-origin, cookie or token auth, and interrupts that resume?
        - (c) Does a third-party AG-UI client (for example CopilotKit) cover (a) well enough for the README to point at it?
        - If (a) or (c) is yes and (b) is yes, the task **closes** with only a README section, "Embedding a chat on a web page", that shows the AG-UI handler plus that client. It adds no code.
        - Expected from reading on 2026-12-05: (a) is no.
      - **If not covered.** New subpath `./ag-ui/widget` → `packages/hosts/ag-ui/src/widget/index.ts`. It is a framework-free browser ES module: `mountPrismChat(element, { endpoint, getToken?, title?, theme? })`.
        - It speaks AG-UI to `createAgUiHandler` and renders the message list, streaming text, and the input box.
        - It renders approval interrupts with the tool name and arguments, following Task 5's rule: no Allow button when the arguments cannot be shown in full.
        - It renders A2UI surfaces through the existing renderer.
        - Text comes from the model, so it goes into the DOM as text nodes only, never `innerHTML`. Markdown is rendered with Task 2's AST into DOM nodes, and links get `rel="noopener noreferrer"` and only `https:`/`http:`/`mailto:`.
        - No server code: the host serves the AG-UI handler and the module file.
      - It is not a channel adapter. The channel runtime exists for third-party chat platforms, while a page that talks to the host's own server is the AG-UI host's job. The task note records this placement.
    - Performance: The widget module stays under 30 KiB minified and has no runtime dependency beyond `@ag-ui/core`, which is already the renderer's only peer.
    - Code Quality: Reuses the renderer's DOM binding and A2UI core; no framework.
    - Security:
      - Model text is never interpreted as HTML.
      - Tokens come from the host's `getToken`, are sent as a header, and are never kept in `localStorage` by the widget.
      - The README states the CSP the widget needs: `script-src 'self'`, no `unsafe-inline`.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/ag-ui/README.md:3, 34-35, 55-57` (handler, renderer, optional peers), `src/handler.ts:120-200`, `src/renderer/{index,bind,core}.ts`; `examples/ag-ui-server.ts`
      - AG-UI protocol events (`@ag-ui/core` 1.0.4); third-party AG-UI clients, checked with the find-docs skill for the decision
    - Options Considered:
      - A `channels/web` adapter with its own HTTP endpoint — rejected: it would duplicate the AG-UI handler's auth, streaming and interrupts in a second server.
      - Build the widget without the decision step — rejected: the owner asked to close it if AG-UI already covers it.
    - Chosen Approach:
      - Decide first; if needed, a small browser client on the existing AG-UI handler and renderer.
    - API Notes and Examples:
      ```ts
      import { mountPrismChat } from "@arnilo/prism-hosts/ag-ui/widget";
      mountPrismChat(document.getElementById("chat")!, { endpoint: "/agent", getToken: () => session.token });
      ```
    - Files to Create/Edit:
      - Decision only: `packages/hosts/ag-ui/README.md` (the embedding section), `plans/270-…md` (the note)
      - If built: `packages/hosts/ag-ui/src/widget/{index,view,input,interrupts}.ts`: new; `packages/hosts/ag-ui/src/__tests__/widget.test.ts` (happy-dom or the renderer's DOM shim, whichever the renderer tests use): new
      - If built: `packages/hosts/package.json` (`exports["./ag-ui/widget"]`), `scripts/bundles.json` (row), the bundle tests Task 1 (g) names, `scripts/compat-baseline/arnilo__prism-hosts.txt` (additive), `packages/hosts/host-builder/data/api.json`
      - If built: `examples/ag-ui-widget.ts` (serves the handler and a page; mock provider) and `examples/README.md`, `scripts/e2e-coverage.json`
      - `docs/index.md` (the AG-UI entry names the widget, if built), `CHANGELOG.md`
    - References:
      - hosts-channels-evals feature bullet "New adapters: … web widget"
  - Test Cases to Write:
    - If closed: none. The task note holds the decision and the README section, and `docs.test.ts` stays green.
    - If built:
      - `model_text_with_html_renders_as_text` (first: `<img src=x onerror=…>` in a delta shows as literal text).
      - `streaming_deltas_append_to_one_message`.
      - `approval_interrupt_shows_arguments_and_resumes`.
      - `oversized_arguments_offer_no_allow_button`.
      - `javascript_link_is_not_clickable`.
      - `widget_bundle_stays_under_30_kib`.
      - `ag_ui_widget_subpath_is_packed_and_importable`.
      - `examples_demos_run_to_completion_and_emit_no_secret` passes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: closed — no; built — yes, a new subpath
    - Docs pages to create/edit:
      - `packages/hosts/ag-ui/README.md`: "Embedding a chat on a web page" in both cases. If the widget is built, add its options and the CSP it needs.
      - `docs/index.md`: the AG-UI entry names the widget, only if built
      - `CHANGELOG.md`: `## [Unreleased]`, Added, only if built
    - `docs/index.md` update: yes if built (scope sentence), no if closed
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

## Verification (whole plan)

- `timeout 600 bun run build:core`
- `timeout 600 bun run typecheck`
- `timeout 900 bun run --filter @arnilo/prism-hosts test`
- `timeout 900 bun run --filter @arnilo/prism-tools test`
- `timeout 600 bun run --filter @arnilo/prism-agent test`
- `timeout 600 bun scripts/host-builder-index.mjs --check`
- `timeout 300 bun scripts/limits-inventory.mjs` (the inventory check; each task that adds a limit ran `--update` then `--emit-docs`)
- `timeout 600 bun test --timeout=0 src/__tests__/docs.test.ts`
- `timeout 1200 bun run test`
- `timeout 1200 bun scripts/release.mjs gate`

## Compromises Made

- To be filled after tasks are completed and tests pass.

## Further Actions

- To be filled after task completion with improvements, rationale, and priority.
