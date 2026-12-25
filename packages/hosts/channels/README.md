# @arnilo/prism-hosts/channels

Host library connecting one Prism `Agent` to Telegram, Signal, Slack, Discord, Microsoft Teams, Google Chat, Twilio (WhatsApp and SMS), and email messaging channels without building another agent runtime, conversation store, or turn queue.

## Overview

- **One Agent per connection** — `connectTelegram(agent, options)`, `connectSignal(agent, options)`, `connectSlack(agent, options)`, `connectDiscord(agent, options)`, `connectTeams(agent, options)`, `connectGoogleChat(agent, options)`, and `connectEmail(agent, options)` bind one host-configured Prism `Agent` directly to chat transports. Each inbound conversation binds to `agent.session({ id })` in the channel state store and runs turns through `session.run(text, { interactive: false })`. Each turn and each approval resume opens that session for its run and closes the handle in `finally`, so open session handles are bounded by active runs (with the kernel's last-handle rule, closing a turn's handle never ends another handle's session). A resume holds one `limits.maxActiveSessions` slot like a new turn.
- **Durable journal** — bindings, `/new` generations, admission deduplication, claims, and staged replies live in host-owned checkpoint and lease stores. Recovery is explicit via `reconcile()`, never an uncoordinated replay. The binding's leaf follows the session after every run, suspended and resumed ones included; a turn whose stored leaf is behind the session's tip (another writer appended) runs once more at the tip, before any model call. A `resolveBinding` `leafId` is a branch point for the binding's first turn. The package declares the two store shapes it accepts locally (`src/checkpoint-contract.ts`, not re-exported) instead of depending on the workflows engine that owns the `checkpoints`/`leases` services.
- **Durable approvals** — when a tool call suspends the run (`RunResult.pending`), a card shows the pending calls with their arguments, and one opaque one-use token binds the decision to the external sender (or to the [approvers the host names](#approvals)), conversation, and expiry. Telegram renders inline callback buttons; Slack renders Block Kit buttons; Discord renders message-component buttons; Signal renders `/approve <token>` and `/deny <token>` commands. The user's reply maps directly to `session.resume(decisions, { interactive: false })`. Controls live `approvalTtlMs` (five minutes by default). A click on an expired control from the bound actor, in the bound conversation and thread, under the same principal and grant revision, while the run still waits on that decision, sends the whole card again with fresh controls ("That approval expired; here it is again.") without resuming the run; the expired token is retired, so one stale click re-issues once. An expired click from anyone else stays a silent `rejected`. While a decision is pending, other messages get "A previous request is awaiting a decision. Answer it, or send /cancel to drop it."
- **Messages behind a pending decision** — a message already queued when a turn suspends for approval waits until the decision (or `/cancel`), then runs. `drain()` does not wait for it, and `stop()` cancels it.
- **Commands** — `/help`, `/status`, `/new`, and `/cancel` are the only commands (`/cancel` stops the current request, cancels queued ones, or drops a decision that is pending). A message is a command only when its first token, after stripping one `@<bot>` suffix, is one of these names; any other text that starts with `/` ("/etc/hosts is not resolving, why?") is an ordinary turn. When the adapter knows its bot username (Telegram polling reads it from `getMe` and sets `ChannelInboundEvent.botUsername`), a command addressed to another bot (`/status@other_bot`) is ignored with `unsupported: unknown_command`, no reply and no turn.
- **Ref-only credentials** — Telegram bot tokens, the Telegram `webhookSecret`, and Signal account credentials MUST be references (`env:<VAR>` or `keyring:<KEY>`), resolved through the agent's assigned credentials slot (`AgentConfig.slots.credentials`, else the kernel's `env:` resolver). Literal credentials fail immediately at connection time with `ChannelTokenLiteralError` (`ERR_PRISM_CHANNEL_TOKEN_LITERAL`). The low-level `createTelegramAdapter` / `createTelegramWebhookHandler` take `botToken` and `webhookSecret` as a `ChannelSecretSource` (`() => Promise<string>`), never a literal string. Tokens and webhook secrets never leak into delivered messages, errors, or diagnostics.
- **Deny by default** — transport inputs are never trusted implicitly. Inbound updates pass through host authorization (`authorize`), verified principal identity, and ownership scopes before any session work begins. `connectTelegram` and `connectSignal` throw `ChannelAuthorizeRequiredError` (`ERR_PRISM_CHANNEL_AUTHORIZE_REQUIRED`) without an `authorize` function; `connectSlack` and `connectDiscord` deny every sender without one; `createChannelRuntime` without one denies every event with reason `no_authorizer`. A Telegram `handleRequest(request)` without `webhookSecret` answers `401` and reads no body, so an unsigned POST cannot forge a sender id. Attachments are downloaded, transcribed (`transcribe`) or extracted (`extractDocumentText`) only after admission authorizes the sender and routes the turn: Telegram passes the work to the runtime as `ChannelAdmitOptions.prepare`, which `admit` calls at most once, and never for a denied, duplicate, command or approval event.
- **Telegram ingress** — the signed webhook takes no receiver lease: concurrent deliveries (Telegram's `max_connections`) are admitted at once, and the runtime deduplicates by `update_id`. Polling holds the receiver lease and refuses to start while a webhook is set. A poll batch admits up to `maxConcurrentAdmissions` chats at once (`connectTelegram` uses `limits.maxActiveSessions`, default 4), each chat in update order, so one slow transcription does not hold up other chats. An update whose admission is retryable (`capacity`, `unavailable`, `stopped`) is parked in memory with its prepared media and retried every second, behind it its chat's later updates; the offset advances past it, so the callback acknowledgement, download and transcription are not repeated. Parked updates are lost if the process stops before they are admitted (Telegram has already been told they were received). At 1,000 parked updates the poller stops advancing its offset and re-polls instead.
- **Streaming previews** — opt-in drafts (`sendDrafts: true`) forward partial text through Telegram `sendMessageDraft` previews while the turn is generating. Previews are never journaled and never replace the final reply. The runtime calls `onAssistantDelta` at most once per `limits.previewIntervalMs` (default 250 ms; `0` previews every delta) and once when the run's stream ends, each time with the whole answer so far, redacted. Each private chat keeps its own latest partial, so concurrent chats never overwrite each other's preview.
- **Delivery and rate limits** — a run releases its slot (`limits.maxActiveSessions`) when it settles, before its reply is sent, so a slow or rate-limited send holds only its own route: the route's next turn starts after the reply is delivered or settled, and other routes keep running. Telegram waits out a 429's `retry_after` only up to `limits.maxRetryAfterMs` (default 60,000 ms, 5 attempts); a longer flood-control wait settles the reply `delivery_failed` at once, with reason `telegram_rate_limited:retry_after_<seconds>s`, for `reconcile` to resend later. Slack and Discord use the same cap and the same rule (`slack_rate_limited:retry_after_<seconds>s`, `discord_rate_limited:retry_after_<seconds>s`); a Discord route blocked past the cap is refused without a request.
- **Long replies** — a reply longer than one platform message (Telegram 3,500 characters, Slack 40,000 or 3,000 with buttons, Discord and Signal 2,000) is split into several messages. A split falls at a paragraph break, else a line break, else a space, and never inside a code point. A fenced code block (```` ``` ```` or `~~~`) is never split when it fits one message; it moves whole to the next message. A block longer than one message is split between its lines, and each part is closed and reopened with the block's own opener line (```` ```ts ````), so every message renders as valid code.
- **Bounded attachments** — attachments carry identifiers only (kinds, transport file IDs, byte counts), never raw bodies or URLs. Inbound voice and document text resolve through host transcribe and extraction hooks before admission.
- **Graceful drain** — `createChannelRuntime` and every `connect*` function accept a shared `HostLifecycle` from `@arnilo/prism-hosts/kit`. While it drains, `admit`/`notify` return `denied: stopped`, the adapters stop taking new events (Socket Mode pauses, Telegram polling stops, Discord Gateway dispatches and signal-cli notifications are ignored), and in-flight turns and their replies are tracked to the lifecycle. `handle.close()` drains the lifecycle before stopping the runtime and adapter.

## Formatting

Models answer in Markdown. The final reply is rendered for each platform (`format: "markdown"`, the default on every `connect*` function and adapter); `format: "plain"` sends the Markdown source as earlier releases did.

| Platform | Sent as | Message size counts |
| --- | --- | --- |
| Slack | `mrkdwn`: `*bold*`, `_italic_`, `` `code` ``, fences, `<url\|label>`, `>` quotes | the rendered markup |
| Telegram | `parse_mode: "HTML"`: `<b>`, `<i>`, `<code>`, `<pre>` with the fence's language, `<a>`, `<blockquote>` | the visible text |
| Signal | plain text with `textStyle` ranges (bold, italic, monospace); a link reads `label (url)` | the visible text |
| Discord | the Markdown source, which Discord renders itself (`format` changes nothing) | the source |
| Teams | `extendedmarkdown`: `**bold**`, `*italic*`, `` `code` ``, fences, Markdown links, `>` quotes; other characters that could form markup, HTML, an image or math are written as character references | the rendered markup |
| Google Chat | Markdown (`MARKUP_SYNTAX_MARKDOWN`): `**bold**`, `*italic*`, `` `code` ``, fences, Markdown links, `>` quotes; other characters that could form markup or a mention get a backslash | the rendered markup |
| Email | an HTML part beside the text part, which holds the Markdown source | one mail, never split |
| WhatsApp (Twilio) | `*bold*`, `_italic_`, `` `code` ``, fences, `> ` quotes; a link reads `label (url)` | the rendered markup |
| SMS (Twilio) | plain text without markup; a link reads `label (url)` | the visible text |

- Headings render as bold and list items as `•` or their number. Tables, images and raw HTML are not parsed; they stay as text.
- Model text cannot form a mention, a broadcast (`<!channel>`) or a tag: everything outside the renderer's own markup is escaped. Only `http:`, `https:` and `mailto:` links become links; any other target stays as the source text. A link's label is model text, so it can differ from where the link goes.
- A style, link or code block that crosses a message boundary is closed in one message and reopened in the next.
- When Telegram cannot parse a message's HTML, that message is resent once as plain text and `diagnostics().renderFallbacks` goes up by one.
- Notices, command replies, `HostUi` prompts and streaming previews are always plain. An [approval card](#approvals) formats only the code block that holds the arguments.

## Files on a reply

With `sendFiles: true` (default off), the `image` and `document` blocks of the final assistant message are sent as files, one message each, after the text.

```ts
await connectSlack(agent, { token: "env:SLACK_BOT_TOKEN", signingSecret: "env:SLACK_SIGNING_SECRET", authorize, sendFiles: true });
```

- Only blocks that carry their bytes are sent. A block that holds a URL is never fetched; it counts as not sent.
- `limits.maxOutboundFiles` (default 4) and `limits.maxOutboundFileBytes` (default 10 MiB, each file) bound them. Both are host settings with no upper cap, but the platform's own limit still applies. The reply says how many files were left out.
- A file that fails after the text was delivered does not fail the reply: the chat gets `[1 file could not be sent.]` and the send result's reason is `files_failed:<count>`.
- Text documents and file names pass the channel's redactor. Image and other binary bytes are sent as they are.
- The delivery journal stores no file bytes. A reply resent by `reconcile` has its text only, and says that its files were left out.
- **Slack** needs the `files:write` bot scope. The upload goes to `files.slack.com` only, without the bot token. **Discord** needs the `Attach Files` permission. **Telegram** sends images up to 10 MiB as photos and everything else as documents. **Teams** shows PNG, JPEG and GIF pictures; any other file counts as failed, because a Teams bot may send one only after the user accepts a consent card. **Google Chat** takes an upload only from a private app (not published to the Marketplace), in a space of its own organization without external users. **Signal** sends the bytes to signal-cli in the `send` request. **Email** attaches the files to the reply mail.

## Authorizing senders

`authorize` is yours to write. For the common case, `allowListAuthorizer` builds one from lists:

```ts
await connectSlack(agent, {
  token: "env:SLACK_BOT_TOKEN", signingSecret: "env:SLACK_SIGNING_SECRET",
  authorize: allowListAuthorizer({
    teams: ["T01"], channels: ["T01:C42"], roles: ["support"],
    identityFor: (input) => directory.lookup(input), // { identity, grantRevision, notifications?, roles? } or undefined
  }),
});
```

- **Lists.** `users` holds `externalActorId` values, `channels` holds `externalConversationId` values, and `teams` holds the sender's own Slack workspace (`claims.userTeamId`), so a Slack Connect guest does not pass on the installing workspace's id. `roles` is checked against the roles `identityFor` returns; one match is enough.
- **Default deny.** A sender must match every list that is set. An empty list matches nobody, a call without any list throws, and `teams` on a platform without team claims (Telegram, Signal, Discord, Teams, Google Chat) denies everyone; list a Discord server's channels as `<guild>:<channel>` in `channels`. A direct message is its own conversation, so `channels` also shuts out direct messages that are not listed.
- **Identity.** `identityFor` runs only after `users`, `teams` and `channels` passed. The helper never makes up an identity: `undefined` or `false` denies.
- **Notices.** `notify` calls `authorize` without claims. `teams` then reads the team from a Slack actor id, and for a shared thread (`SHARED_THREAD_ACTOR`) only `channels` and `roles` apply, because no sender is named.

The lists are copied when the function is built; for lists that change while the process runs, check them in `identityFor`.

## Admission audit

`onAdmission` receives one record per `admit` and `notify` outcome, on every `connect*` function and `createChannelRuntime`:

```ts
await connectSlack(agent, {
  token: "env:SLACK_BOT_TOKEN", signingSecret: "env:SLACK_SIGNING_SECRET", authorize,
  onAdmission: (record) => audit.write(record),
  auditKey: "env:CHANNEL_AUDIT_KEY",
});
// { at, connectionId: "slack-default", action: "message", status: "denied", reason: "rejected",
//   operationId?, principal?: { kind, id }, eventHash, conversationHash, threadHash?, actorHash }
```

- **Status.** `accepted`, `denied` or `unsupported` with the admission's `reason`, or `duplicate` for an event or notice that was admitted before. `action` and `principal` are absent when the event was refused before anyone was identified (`stopped`, `malformed`, `oversized`). For `notify`, `principal` is the caller's identity and there is no `actorHash`. `accepted` means admitted, not that the run succeeded.
- **No text.** A record never holds message text, approval tokens or attachments.
- **Ids are hashed.** The `*Hash` fields are the hex HMAC-SHA256 of the platform id under `auditKey`, so the same id gives the same hash and you can compute it to find someone's records. The event id is hashed too, because a Slack button's event id contains the sender's user id. Use a random key of 32 bytes or more and keep it: a new key breaks the link to older records. `connect*` takes a ref (`env:` or `keyring:`); `createChannelRuntime` takes a function that returns the key.
- **Raw ids** (`eventId`, `externalConversationId`, `threadId`, `externalActorId`) are added only with `auditRawIds: true`. `onAdmission` with neither option throws `ChannelAuditKeyRequiredError` (`ERR_PRISM_CHANNEL_AUDIT_KEY_REQUIRED`).
- **It cannot change an admission.** The callback runs beside it and is not awaited. If it throws, or the key cannot be read, that record is lost and the host logger gets `channel admission audit failed`. `drain()` and `close()` wait for records being written (`close()` up to `limits.stopDeadlineMs`).
- **Volume.** Every event the adapter passes on gets a record. With `followUps: "thread"` that includes unmentioned messages in threads without a conversation (`unsupported`, `unbound_thread`); drop those in `onAdmission` if you do not want them.

## Shared threads

By default each sender has their own session, also when several people write in one thread. With `threadSessions: "shared"`, all authorized senders of a thread share one session.

```ts
await connectSlack(agent, {
  token: "env:SLACK_BOT_TOKEN", signingSecret: "env:SLACK_SIGNING_SECRET", authorize, checkpoints, leases,
  threadSessions: "shared", followUps: "thread",
  sharedOwnership: ({ identity }) => ({ tenantId: identity.tenantId }),
  speakerLabel: (identity) => directory.nameOf(identity.principal.id),
});
```

- **What is a thread.** An event with a `threadId`: a Slack thread, a Telegram topic or reply thread, a Discord thread channel. Direct messages and messages outside a thread stay per sender. Signal has no threads, so the option changes nothing there. Turning the mode on or off starts new sessions; the old ones are not merged.
- **Scope.** `sharedOwnership` is required (`ChannelSharedOwnershipRequiredError`, `ERR_PRISM_CHANNEL_SHARED_OWNERSHIP`). It returns the ownership scope of the thread's session, journal records and memory. Return the same scope for every sender of a thread and leave `userId` out: with one sender's `userId`, everyone else is refused. A sender the scope does not cover (another tenant, or another account when the scope names one) is denied `rejected`; a function that throws denies `authorization_failed`. A scope that follows each sender's tenant gives a thread with two tenants two sessions.
- **Who sees what.** Everyone who may write in the thread shares its history, so what one sender tells the agent can appear in an answer to another. Each event is still authorized on its own, and each run has the principal of the sender who started it: tools run with that sender's rights.
- **One turn at a time.** Messages queue in order, up to `limits.maxPendingPerBinding`. `/new` starts a new conversation for the whole thread; `/cancel` stops the running turn and drops the queued ones, whoever sent them. Both need `authorize` to accept the sender for `command`.
- **Speaker labels.** The model reads each message as `[label] text`. The label is `speakerLabel(identity)`, or the principal id; it is cut to one line of 128 characters without brackets. Use host data, not a platform display name, which its owner can change. Only the label at the start of a message is the host's: a sender can type `[someone] …` in the text after it.
- **Approvals.** The sender whose message needs the approval decides, unless the host names [approvers](#approvals); a click by anyone else is denied.
- **`resolveBinding`** receives `externalActorId: SHARED_THREAD_ACTOR` for a shared thread, once per conversation.
- **Host operations.** `notify` to a shared thread calls `authorize` with `action: "notify"` and `externalActorId: SHARED_THREAD_ACTOR`; answer with the identity you pass to `notify` and `notifications: true`. `listUnresolved`, `reconcile` and `prune` work in the scope of the identity you pass, so use a service identity whose scope equals the shared one (no `userId`).

### Follow-ups without a mention

`followUps: "thread"` on `connectSlack`, `connectDiscord` and `connectTeams` (default off) admits a message that does not mention the bot when its thread already has a conversation: the thread's own in shared mode, the sender's own otherwise. Every other unmentioned message is ignored without a reply or a journal record (`unsupported`, reason `unbound_thread`). Each unmentioned message in a thread costs one `authorize` call and, when the thread is not in memory, one journal read. Telegram admits every group message that reaches the bot.

## Approvals

A run that waits for approval sends one card. It names each pending tool call with its reason and its full arguments: sorted, indented JSON in a code block, redacted with the channel redactor. Invisible and text-direction characters are written as `\uXXXX`.

- **One card, one decision.** When a round has several gated calls, the card lists all of them, and Allow once or Deny applies to all.
- **All or nothing.** A card is never cut or split. It has no Allow control, only Deny, when the text does not fit the platform (Slack 3,000 characters after escaping, Telegram 3,500, Discord 2,000, Teams 24,000 of card JSON, Google Chat 24,000 bytes of card JSON, Signal 2,000 and Twilio 1,600 with their reply commands), `limits.maxResponseBytes`, or the agent's `ceilings.askPreviewChars`. The same holds for a call of a delegated agent, an elicitation, and arguments the redactor removes a field from: they cannot be shown in full.
- **`decisionUrl(input)`** returns a link to your own approval page; a card without Allow shows it. The chat keeps waiting after a decision made there: send `/cancel` to go on in the chat.
- **Held calls.** A call that a package holds is marked with its holder. The button reads Check again when every call on the card is held; no answer releases such a call, and a new card follows while it is still held. See [Holding a call](../../../docs/hooks.md#holding-a-call).

### Named approvers

`approvers` lets the host say who decides instead of the requester, and where the card goes:

```ts
await connectSlack(agent, {
  token: "env:SLACK_BOT_TOKEN",
  signingSecret: "env:SLACK_SIGNING_SECRET",
  authorize,
  approvers: async ({ pending, requester }) => ({
    identities: await directory.approversFor(requester.tenantId, pending.map((call) => call.scope.toolName)),
    destination: { externalConversationId: "T01:C0APPROVALS" }, // or "thread"
  }),
});
```

- **Who.** A click counts when `authorize` accepts the sender for `approval` and returns an identity with the tenant, principal kind and principal id of a listed one (and its account, when the list names one). The requester decides only when listed. Names and message text are never used.
- **Where.** `"thread"` is the conversation that asked. Any other destination must be on the same connection, and the bot must be able to post there. A click from another place is denied. The requester is told that approval was asked for, then "Approved by …", "Denied by …" or, for held calls, "Checked again by …" with the `speakerLabel` of the approver.
- **Whose run.** The run goes on as the requester: tools and credentials stay theirs, and `decision.resolved` names the requester. The approver is in the approval record (`decidedBy`) and in the click's [admission record](#admission-audit).
- **Checked again.** Before the run goes on, `authorize` is called for the requester with `action: "message"`, the ids and claims of the first message, and an empty text. A refusal, another principal or another grant revision ends the request. If `authorize` throws, the card stays usable.
- **First answer wins.** The token works once, for any one of the approvers.
- **Nobody to ask.** If `approvers` throws, or names no active identity or no valid destination, the request gets no controls and the host logger gets the error. The requester can still `/cancel`.
- **Turning it on** makes cards already sent to requesters unusable; `/cancel` frees those conversations.

A host that calls `createChannelRuntime` itself passes `capabilities: adapter.capabilities`; without it a card may hold 2,000 characters. An adapter gets `ChannelReply.card: true` and must send that text as one message.

## Answering `HostUi` requests

`channelHostUi({ connection, chat, ownership, kinds? })` lets a paired Telegram or Signal chat answer questions from another agent. Replies pass through the connection's existing `authorize` callback and never start a channel agent turn.

```ts
import { channelHostUi, connectTelegram, createChannelPairingStore } from "@arnilo/prism-hosts/channels";

// checkpoints, ownership, channelAgent and authorizePairedSender belong to the host.
// The authorizer verifies the exact sender/chat/thread and returns an active identity
// in this ownership scope plus the current grantRevision, or false.
const connection = await connectTelegram(channelAgent, {
  token: "env:TELEGRAM_TOKEN", checkpoints, authorize: authorizePairedSender,
});
const pairings = createChannelPairingStore({ checkpoints });
const pairing = await pairings.create({
  ...ownership, connectionId: "telegram-default",
  externalConversationId: "101", externalActorId: "202", grantRevision: "1",
});
// Consume only after the operator confirms the pairing in a trusted host interface.
const confirmed = await pairings.consume({ ...ownership, connectionId: "telegram-default", token: pairing.token });
if (confirmed.status !== "consumed") throw new Error("Pairing was not confirmed");
const ui = channelHostUi({
  connection, chat: `pair:${pairing.token}`, ownership,
  kinds: ["confirm", "select", "input", "notify"],
});
// Pass ui as another agent's host.ui, or as a routeHostUi route.
const answer = await ui.request({ kind: "confirm", title: "Deploy the release?" });
```

`chat` is a reference to a consumed pairing token in the connection's checkpoint store, scoped to `ownership`; it is not a chat id or alias. Keep the reference in trusted host configuration. `ChannelPairingStore.resolve` reads the confirmed destination; an unconsumed token is refused. The pairing token's initial expiry bounds confirmation; continued use of a consumed pairing requires the authorizer's active grant at the same revision. Revoke or change that grant to disable it. HostUi uses the existing `approval` authorization action, including for notifications. The outbound check supplies the paired ids, a synthetic `ui-...` event id and empty text; it carries no transport claims. Incoming checks carry the actual reply context. Connections constructed by `connectTelegram` or `connectSignal` support this private binding; fabricated connection objects return `unavailable`. Signal must be started before it can send.

| Request | Chat behavior |
| --- | --- |
| `confirm` | Telegram Yes/No buttons; Signal equivalent `/answer <token> 0` or `1` commands. No returns `answered: false`. |
| `select` | Up to eight unique values; Telegram buttons or Signal indexed reply commands. Multi-select lists zero-based indexes and expects `/answer <token> 0,2`. |
| `input` | Prompt expects `/answer <token> <text>` on either transport, so concurrent questions stay distinct. Initial input values are not echoed. |
| `notify` | Sends the message and returns `answered` only when delivery and its journal update succeed. |
| Other kinds | `unavailable`; no outbound message. |

Prompts and labels are plain text, with credential redaction. One bounded message is sent per request: the rendered prompt, including Signal command controls, must fit 2,000 UTF-16 code units and `limits.maxResponseBytes`; overlong prompts/labels return `unavailable`. Both connect functions accept existing channel `limits`, including `approvalTtlMs`, `maxPendingPerBinding`, and `maxPendingPerProcess`. These limits are shared across HostUi instances on the same connection runtime. No dependency or model call is added.

Each question writes a hashed-token correlation record and stages the outbound prompt in the existing delivery journal before sending; settlement consumes the token with CAS. The journal holds outbound prompts and controls, never input answers. Identity, principal, grant revision, ownership, conversation, actor and thread must match at reply time. Missing authorizers, unconfirmed pairings, revoked identities, changed grants, persistence failures and failed delivery fail closed. `/answer` is reserved: malformed, unknown, expired and already-consumed replies cannot become ordinary prompts. An authenticated reply to a settled/expired question gets an expired notice; foreign senders get no notice.

Waiters expire within `approvalTtlMs` (default and hard maximum five minutes) and resolve `unavailable` when the connection closes. A router timeout does not cancel a channel question: late inline answers are discarded by the router, and a fresh suspension offer can duplicate the prompt. Neither transport currently exposes message editing through this library. Waiters and answer values are not persisted; after restart, offer the suspended decision again. Old tokens receive an expired notice and cannot answer the fresh offer. Original channel-owned `/approve` and `/deny` approvals retain their durable resume behavior.

## Usage

### Telegram

```ts
import { createAgent } from "@arnilo/prism";
import { connectTelegram } from "@arnilo/prism-hosts/channels/telegram";

const agent = await createAgent({
  id: "support-agent",
  model: "anthropic:claude-3-5-sonnet",
});

// Connect to Telegram using environment variable references. `authorize` is required; it maps a
// verified sender to an identity and grant revision, or returns false.
const allowed = new Set(["202"]); // Telegram user ids the host trusts
const bot = await connectTelegram(agent, {
  token: "env:TELEGRAM_BOT_TOKEN",
  webhookSecret: "env:TELEGRAM_WEBHOOK_SECRET", // required for handleRequest(request); without it every POST gets 401
  authorize: ({ externalActorId }) =>
    allowed.has(externalActorId) ? { identity: identityFor(externalActorId), grantRevision: "1" } : false,
  sendDrafts: true,
});

// Long polling
await bot.start();

// Or mount the signed webhook into an HTTP server (e.g. Bun.serve / Hono / Node http).
// Telegram sends the secret in X-Telegram-Bot-Api-Secret-Token (setWebhook secret_token).
export default {
  port: 8080,
  fetch: (req: Request) => bot.handleRequest(req),
};
```

### Signal

```ts
import { createAgent } from "@arnilo/prism";
import { connectSignal } from "@arnilo/prism-hosts/channels/signal";

const agent = await createAgent({
  id: "signal-bot",
  model: "anthropic:claude-3-5-sonnet",
});

// Connect to signal-cli via Unix domain socket
// `authorize` is required: connectSignal throws ChannelAuthorizeRequiredError without it.
// `policy` is the operator's attestation: ChannelPolicyRequiredError (ERR_PRISM_CHANNEL_POLICY_REQUIRED)
// without it. Nothing fills it in for you.
const allowed = new Set(["<sender-uuid>"]);
const bot = await connectSignal(agent, {
  account: "env:SIGNAL_ACCOUNT",
  socketPath: "/run/prism/signal.sock",
  policy: { acceptableUse: "operator_approved", gplDistribution: "operator_approved", termsVersion: "2026-12" },
  authorize: ({ externalActorId }) =>
    allowed.has(externalActorId) ? { identity: identityFor(externalActorId), grantRevision: "1" } : false,
});

await bot.start();
```

### Slack

```ts
import { connectSlack } from "@arnilo/prism-hosts/channels/slack";

const slack = await connectSlack(agent, {
  token: "env:SLACK_BOT_TOKEN",                 // xoxb- bot token
  signingSecret: "env:SLACK_SIGNING_SECRET",    // Events API over HTTP
  // appToken: "env:SLACK_APP_TOKEN",           // or Socket Mode (xapp-, connections:write)
  checkpoints, leases,
  // Team-based access: check the sender's own team, not the installing workspace.
  authorize: ({ claims, externalActorId }) =>
    claims?.userTeamId === "T1" && !claims.isExternalShared && { identity: identityFor(externalActorId), grantRevision: "1" },
});
Bun.serve({ port: 8791, fetch: (request) => slack.handleRequest(request) }); // Events API
await slack.start();                                                   // Socket Mode only
```

- **Setup.** Create a Slack app with the bot scopes `app_mentions:read`, `chat:write`, and `im:history` (plus `files:write` for `sendFiles`), and subscribe to the `app_mention` and `message.im` bot events. For the Events API, point Event Subscriptions and Interactivity at the mounted handler. For Socket Mode, enable it and pass an app-level token with `connections:write` instead; no public URL is needed. Both transports feed one parser.
- **Verification.** Over HTTP every request is checked before its body is parsed: `X-Slack-Signature` must be the HMAC-SHA256 of `v0:<timestamp>:<raw body>` under the signing secret, compared in constant time, and the timestamp must be within 5 minutes. Anything else answers 401, including every request when no `signingSecret` is configured. The `url_verification` challenge is answered only when signed. Socket Mode trusts the socket opened with the app token.
- **Acknowledgement.** The capability is `acknowledgement: "deadline"`: each event is admitted (authorized and claimed in the journal) and then acknowledged, within Slack's 3-second rule. A retryable admission (`capacity`, `unavailable`, `stopped`) answers 503, or leaves the Socket Mode envelope unacknowledged, so Slack redelivers.
- **Routes.** The runtime holds at most `limits.maxRoutes` conversation routes in memory (default 1,000; every Slack thread is one). When the map is full, the least recently used idle route whose state can be rebuilt (from its journal binding, or re-derived from the event when there is no journal) is evicted, so `capacity` means every route is busy, suspended, or holds state that lives only in memory.
- **Events.** Only `app_mention` and direct messages (`message` with `channel_type: "im"`) start turns, plus thread replies with `followUps` (below). Events with `bot_id` or any `subtype` other than `file_share` (edits, joins, the bot's own messages) are ignored. Events deduplicate on `event_id`, so a Slack retry runs once; a button click deduplicates on message ts + action ts + user.
- **Binding.** `externalConversationId` is `<team>:<channel>`, where `<team>` is the installing workspace, and `externalActorId` is `<userTeamId>:<user>`. Claims: `teamId` (the installing workspace), `userTeamId` (the sender's own team: the event's `user_team`, else the installing team), `enterpriseId` (the Enterprise Grid org, when there is one), `isExternalShared` (true in a Slack Connect channel, or for a sender whose team is not the installing one), and `channelType`. A Slack Connect guest from another organization who mentions the bot in a shared channel carries their own `userTeamId` and `isExternalShared: true`, so authorize on `userTeamId`: a check on `teamId` alone admits the guest. A mention starts (or continues) a thread on its message, and each sender has their own session in it (one session for all with [shared threads](#shared-threads)). A DM is one session unless the user replies in a thread. A follow-up in a channel thread must mention the bot again unless `followUps: "thread"` is set. Slack treats a leading `/` as a slash command, so `!new`, `!status`, `!cancel`, `!help`, and `!answer` are accepted for the runtime commands.
- **Deny by default.** `authorize` is required. Without it every event is denied; Slack never falls back to the runtime's open default.
- **Replies.** Replies post in the bound thread with `chat.postMessage`, split at 40,000 characters (3,000 when buttons are attached, the Block Kit section limit), rendered as `mrkdwn` (see [Formatting](#formatting)) with `&`, `<`, and `>` escaped so model text cannot ping `@channel` or a user, and with link unfurling off. A 429 is waited out for its `Retry-After` (up to `limits.maxRetryAfterMs`, 5 attempts; a longer wait settles `delivery_failed`); delivery is journaled and reconciled like Telegram's.
- **Approvals.** The [approval card](#approvals) is one message with Allow once / Deny buttons. A click is honored only from the bound user in the bound conversation and thread (or a named approver at the card's destination), before `approvalTtlMs`, once.
- **Previews.** With `sendDrafts: true`, one preview message shows the tail of the answer, updated with `chat.update` at most once per `draftIntervalMs` (default 1,000). It is deleted with `chat.delete` after the reply settles, delivered or not. A preview write that fails is dropped.
- **Inbound files.** A message with files (`subtype: "file_share"`, or a mention with `files`) is a turn whose attachments carry the Slack file id, MIME type, size and name, never `url_private`; up to 8 files. Images reach the model only when it declares image input and the host passes `fetchAttachment` (for example `files.info` plus a download with the bot token, which needs `files:read`). Otherwise the chat gets `That attachment cannot be processed by the selected agent.` and no model call is made; a document with a caption runs as a text turn.
- **Follow-ups.** `followUps: "thread"` also needs the `message.channels` and `message.groups` bot events with the `channels:history` and `groups:history` scopes. `connectSlack` then reads the bot's user id with `auth.test` and fails if it cannot. Slack sends a mention both as `app_mention` and as `message`; the second copy is skipped.

#### Installing in many workspaces

One Slack app can serve many workspaces from one connection. `createSlackInstaller` runs Slack's OAuth v2 install and stores each workspace's bot token; `connectSlack({ installations })` uses the token of the team each call is for.

```ts
import { connectSlack, createSlackInstaller, type SlackInstallationStore } from "@arnilo/prism-hosts/channels/slack";

const installations: SlackInstallationStore = mySlackInstallations; // save / find / delete, one record per team

const installer = createSlackInstaller({
  clientId: "env:SLACK_CLIENT_ID", clientSecret: "env:SLACK_CLIENT_SECRET",
  redirectUrl: "https://bot.example.com/slack/oauth_redirect",
  scopes: ["app_mentions:read", "chat:write", "im:history"],
  stateSecret: "env:SLACK_STATE_KEY",          // at least 32 bytes
  installations, credentials, checkpoints,
  onFailure: (failure, slackError) => log.warn("slack install failed", { failure, slackError }),
});
const slack = await connectSlack(agent, {
  signingSecret: "env:SLACK_SIGNING_SECRET", installations, credentials, authorize, checkpoints, leases,
});

Bun.serve({ port: 8791, fetch: (request) =>
  new URL(request.url).pathname === "/slack/events" ? slack.handleRequest(request) : installer.handleRequest(request) });
```

- **Routes.** `GET /slack/install` (`installPath`) redirects to Slack; the path of `redirectUrl` takes Slack's answer. Every page is fixed text. Anyone who can open the install link can add their workspace, so put your own login in front of it when only some people may. `authorize` still decides who may talk to the agent.
- **Where the token goes.** `credentials` is a resolver with `store` (default: the resolver object at the agent's `slots.credentials`; a slot that a package claims is not visible here, so pass one). Construction fails without `store`. The token is written as `keyring:slack-bot-<appId>-<teamId>` under the principal `{ kind: "service", id: "prism-slack-installer" }`, and the installation record holds only that reference. Give both functions the same resolver and the same `installations`.
- **State.** `state` is signed with `stateSecret`, expires after 10 minutes and works once. Used states are remembered in `checkpoints`, or without it in this process only: pass a durable store when several processes serve the routes.
- **`token` or `installations`.** Give exactly one. A record and its token are kept in memory for `installationCacheMs` (default 300,000).
- **Unknown workspace.** An event from a team without an installation is acknowledged and denied with `unknown_installation` (see [Admission audit](#admission-audit)). If the installation store or the token cannot be read, the event is not acknowledged and Slack sends it again.
- **Uninstall.** Subscribe to `app_uninstalled` and `tokens_revoked`. Either deletes the token and the record; an event older than the current installation is ignored. Another process may use its cached copy until `installationCacheMs` has passed.
- **Not supported.** Org-wide installs on Enterprise Grid (install in each workspace instead) and apps with token rotation: both are refused with a fixed page.
- **Named approvers.** The [approvers](#approvals)' `destination` must be in a workspace that installed the app.
- **Tests and local runs.** `createMemorySlackInstallationStore()` keeps the records in memory.

### Discord

```ts
import { connectDiscord } from "@arnilo/prism-hosts/channels/discord";

const discord = await connectDiscord(agent, {
  token: "env:DISCORD_BOT_TOKEN", applicationId: "1234567890",
  // publicKey: "env:DISCORD_PUBLIC_KEY",       // only with an Interactions Endpoint URL
  checkpoints, leases,
  authorize: (input) => allowed(input.externalActorId) && { identity: identityFor(input), grantRevision: "1" },
});
await discord.start(); // opens the Gateway and resolves on READY
// Optional Interactions endpoint: Bun.serve({ port: 8792, fetch: (request) => discord.handleRequest(request) });
```

- **Setup.** Create an application with a bot, enable the privileged **Message Content** intent in the developer portal, and invite the bot with the `Send Messages`, `Read Message History`, and `Send Messages in Threads` permissions (plus `Attach Files` for `sendFiles`). The connection identifies with `GUILD_MESSAGES`, `DIRECT_MESSAGES`, and `MESSAGE_CONTENT` (`DISCORD_GATEWAY_INTENTS`). Without Message Content, guild text arrives empty except for mentions.
- **Gateway.** `start()` reads `GET /gateway/bot`, connects to Gateway v10, and resolves on READY. The client sends the first heartbeat after `heartbeat_interval × jitter`, treats a missed ACK as a dead connection, and resumes on `resume_gateway_url` with the last sequence. It resumes on op 7, identifies afresh on op 9 with `d: false` (or close 4007/4009), and reconnects with backoff (1 s doubling to 30 s). A fatal close (4004 bad token, 4014 intents not enabled, and the other 401x codes) stops reconnecting; before READY it rejects `start()`. The only periodic work is the heartbeat.
- **Interactions.** Component clicks arrive over the Gateway by default and are acknowledged with `DEFERRED_UPDATE_MESSAGE` (callback type 6) on the interaction callback route, alongside admission and within Discord's 3-second deadline. With an Interactions Endpoint URL configured, pass `publicKey` (hex, or an `env:`/`keyring:` ref) and mount `handleRequest(request)`: each request is verified with Ed25519 over `X-Signature-Timestamp` + raw body before parsing (and refused outside a 5-minute window), PING answers PONG, and the HTTP response carries the type 6 acknowledgement. Without `publicKey` every request answers 401.
- **Messages.** Guild messages start turns only when they mention the bot (or follow up in a thread, with [`followUps`](#follow-ups-without-a-mention)); DMs always do. The bot's own messages are always ignored; messages from other bots, system users, and webhooks are ignored unless `allowBots: true`. Only default and reply messages are read. Messages deduplicate on the message id and clicks on the interaction id.
- **Binding.** `externalConversationId` is `<guild>:<channel>` (or `dm:<channel>`) and `externalActorId` is the Discord user id; `claims.guildId` and `claims.channelType` carry the rest. A Discord thread is its own channel, so each sender has their own session in each thread. With `threadSessions: "shared"` or `followUps: "thread"` the adapter must know which channels are threads: it sends one `GET /channels/<id>` for the first message in a channel and remembers the answer (1,000 channels). In shared mode a thread's events then carry its channel id as `threadId`. If that request fails, an unmentioned message is dropped, and a mention is answered in the sender's own session; the next message asks again. Leading bot mentions are stripped, and `!new`, `!status`, `!cancel`, `!help`, and `!answer` work alongside the `/` forms.
- **Deny by default.** `authorize` is required. Without it every event is denied; Discord never falls back to the runtime's open default.
- **Replies.** Replies post in the bound channel, split at 2,000 characters (see Long replies), with `allowed_mentions: { parse: [] }` so model text cannot ping `@everyone`, and with embeds suppressed. Per-route rate-limit buckets are honored: an exhausted bucket (`X-RateLimit-Remaining: 0`) blocks its route until `X-RateLimit-Reset-After`, and a 429 blocks its route (or every route when `global`) for `retry_after` before the send is retried (up to `limits.maxRetryAfterMs`, 5 attempts; a longer wait settles `delivery_failed`). Delivery is journaled and reconciled like Telegram's.
- **Approvals.** The [approval card](#approvals) is one message with Allow once / Deny buttons. A click is honored only from the bound user in the bound conversation (or a named approver at the card's destination), before `approvalTtlMs`, once.
- **Previews.** With `sendDrafts: true`, one preview message shows the tail of the answer, edited at most once per `draftIntervalMs` (default 1,000) and deleted after the reply settles, delivered or not.
- **Not supported.** Slash commands, inbound attachments, and sharding. Two processes connected with the same bot both receive every event; the runtime's journal admits each message once.

### Microsoft Teams

```ts
import { connectTeams } from "@arnilo/prism-hosts/channels/teams";

const teams = await connectTeams(agent, {
  appId: "env:TEAMS_APP_ID",             // the bot's Microsoft app (client) id
  appPassword: "env:TEAMS_APP_PASSWORD", // its client secret; a reference only
  tenantId: "env:TEAMS_TENANT",          // your Entra tenant id
  checkpoints, leases,
  authorize: (input) => allowed(input.externalActorId) && { identity: identityFor(input), grantRevision: "1" },
});
await teams.start(); // checks the credentials; nothing is polled
Bun.serve({ port: 8793, fetch: (request) => teams.handleRequest(request) });
```

`connectTeams` is exported from this subpath only, so hosts without Teams do not load it.

- **Setup.** Register a **single-tenant** app in Microsoft Entra ID and create a client secret. Create an Azure Bot resource with that app id and tenant, set its messaging endpoint to the public HTTPS URL that reaches `handleRequest`, and add the Microsoft Teams channel. Then upload a Teams app package whose manifest lists the app id under `bots` with the scopes you want (`personal`, `team`, `groupChat`). Multi-tenant bots, government clouds and the Bot Framework Emulator are not supported.
- **Verification.** Every request needs a Bot Framework JWT, checked before the body is read: RS256 under a key from Microsoft's published list that is endorsed for `msteams`, issuer `https://api.botframework.com`, `appId` as audience, and a lifetime with 5 minutes of clock skew. Then the token's `serviceurl` claim must equal the activity's `serviceUrl`. A failure answers 401 and admits nothing; another tenant's activity answers 403; unreadable keys answer 503. The keys are cached for 24 hours. An unknown key id reloads them at most every 5 minutes.
- **Events.** Every message of a personal chat starts a turn. In a channel or group chat, a message must mention the bot, or follow up in a thread with `followUps` (Teams delivers unmentioned messages only to an app with the `ChannelMessage.Read.Group` consent). The bot's own mention is removed; mentions of others stay in the text. `!new`, `!status`, `!cancel`, `!help` and `!answer` work alongside the `/` forms. Other activity types are acknowledged and ignored; an `invoke` answers 501.
- **Acknowledgement.** An event is admitted and then answered 200. A retryable admission (`capacity`, `unavailable`, `stopped`), or an access token that cannot be fetched, answers 503. Microsoft's pages do not promise that Teams delivers it again.
- **Binding.** `externalConversationId` is `<tenant>:<conversation id>`, and `externalActorId` is `<tenant>:<Entra object id>`, both with the ids in lower case; a sender without an object id is ignored. The part of the conversation id after `;messageid=` is the `threadId`. A conversation id that would exceed 256 bytes becomes `<tenant>:sha256:<hex>`. Claims: `tenantId` (the conversation's tenant) and `conversationType` (`personal`, `groupChat` or `channel`). An activity does not state a guest's home tenant, so there is no `userTeamId` claim.
- **Deny by default.** `authorize` is required (`ChannelAuthorizeRequiredError` without it).
- **Replies.** Replies go to the conversation's `serviceUrl`, which only a verified activity can set, through the DNS-pinned client. That address is saved in `checkpoints` once per conversation, after the first admitted message, and is not deleted by the retention sweep. Without a durable store nothing can be sent after a restart until the next message arrives (`notify` answers `rejected`). A conversation the bot has had no admitted message from cannot be written to (`unknown_conversation`); this includes an `approvers` destination. Text is split at 28,000 characters of markup. Statuses 412, 429, 502, 503 and 504, and a failed access-token request (`teams_token_unavailable`), are retried up to 5 attempts, after `Retry-After` or a 1 to 20 s backoff; a wait over `limits.maxRetryAfterMs` settles `delivery_failed`. A 401 is tried once more with a new token. Microsoft asks bots to retry 502 and 504, so in rare cases a message can appear twice.
- **Approvals.** The [approval card](#approvals) is an Adaptive Card. Its text is sent as `TextRun`s, which Teams shows without reading Markdown. A click is honored only from the bound user in the bound conversation and thread (or a named approver at the card's destination), before `approvalTtlMs`, once. The place is the one the card was sent to: each button names it, so an approver destination in a channel needs no `threadId`. The buttons stay visible after a decision; a second click changes nothing.
- **Access token.** The bot's token comes from `login.microsoftonline.com/<tenant>/oauth2/v2.0/token` and is renewed 5 minutes before it expires. Refused credentials report `degraded` with `ERR_PRISM_CHANNEL_AUTH`, and `running` once they work again.
- **Not supported.** Previews (`sendDrafts`), and reading inbound pictures and files: a picture, or a file without text, gets `That attachment cannot be processed by the selected agent.`; a file with text runs as a text turn.

### Google Chat

```ts
import { connectGoogleChat } from "@arnilo/prism-hosts/channels/google-chat";

const chat = await connectGoogleChat(agent, {
  projectNumber: "123456789012",             // the project's number, not its id
  endpointUrl: "https://bot.example/chat",   // exactly as configured in the console
  addOn: true,                               // "Build this Chat app as a Google Workspace add-on" is selected
  serviceAccountKey: "env:GOOGLE_CHAT_KEY",  // the JSON key file; a reference only
  checkpoints, leases,
  authorize: (input) => allowed(input.externalActorId) && { identity: identityFor(input), grantRevision: "1" },
});
await chat.start(); // checks the service account; nothing is polled
Bun.serve({ port: 8794, fetch: (request) => chat.handleRequest(request) });
```

`connectGoogleChat` is exported from this subpath only, so hosts without Google Chat do not load it.

- **Setup.** In a Google Cloud project, enable the Google Chat API and open its **Configuration** page: give the app a name, turn on interactive features (direct messages, and spaces if you want them), and set the connection to **HTTP endpoint URL** with the public HTTPS URL that reaches `handleRequest`. Use one URL for every trigger. Then create a service account in the same project, create a JSON key for it, and store the whole file as the secret. The account needs no role. Pub/Sub, Apps Script and Dialogflow connections are not supported.
- **Which token Chat sends.** It depends on the app's configuration, and the options must match it. A request with another kind of token answers 401.

  | Configuration page | Options | Accepted token |
  | --- | --- | --- |
  | Built as a Google Workspace add-on (the default for new apps) | `endpointUrl`, `addOn: true` | Google ID token, audience `endpointUrl`, of the project's own `service-<number>@gcp-sa-gsuiteaddons.iam.gserviceaccount.com` |
  | Not an add-on, authentication audience "Project Number" | neither | JWT issued and signed by `chat@system.gserviceaccount.com`, audience `projectNumber` |
  | Not an add-on, authentication audience "HTTP endpoint URL" | `endpointUrl` | Google ID token, audience `endpointUrl`, of `chat@system.gserviceaccount.com` |

  Prefer one of the first two. `chat@system.gserviceaccount.com` serves every Chat app, so the last kind does not prove which app the event is for: somebody else's app that names your URL gets such a token too.
- **Verification.** The token is checked before the body is read: RS256 under a key from Google's published list, issuer, audience, account, and a lifetime with 5 minutes of clock skew. A failure answers 401 and admits nothing. An event of the other shape (add-on or not) answers 400, and unreadable keys answer 503. The keys are cached for their `max-age` (at most 24 hours); an unknown key id reloads them at most every 5 minutes.
- **Events.** Every message of a direct chat starts a turn; in a space or group chat Chat sends only messages that mention the app or use its slash command, so there is no `followUps`. Mentions of Chat apps are removed (`argumentText`). `!new`, `!status`, `!cancel`, `!help` and `!answer` work everywhere; the `/` forms work when you register them as slash commands. Link previews, message actions, dialogs, other events and everything a bot sent are acknowledged and ignored.
- **Acknowledgement.** An event is admitted and then answered 200 with `{}`; the reply goes through the Chat API. A retryable admission (`capacity`, `unavailable`, `stopped`), or an access token that cannot be fetched, answers 503. Google may deliver such an event again a few times, without a guarantee.
- **Binding.** `externalConversationId` is the space (`spaces/<id>`) and `externalActorId` the user (`users/<id>`), never the display name. In a named space the message's thread (`spaces/<id>/threads/<id>`) is the `threadId`. Direct and group chats are one conversation, except inside a thread or a session. Claims: `spaceType` (`SPACE`, `GROUP_CHAT` or `DIRECT_MESSAGE`) and, for a Workspace user, `domainId`, the opaque id of the user's own organization. People outside your organization can reach the app when a space allows them: check `domainId`, or list users.
- **Deny by default.** `authorize` is required (`ChannelAuthorizeRequiredError` without it).
- **Replies.** Messages go to `chat.googleapis.com` only, into the event's thread. Text is split at 4,000 characters of markup. Characters that could form markup get a backslash, or inside a bare URL a percent-encoding (`~` becomes `%7E`), so the link still works. Rate limits (429), server errors, lost answers and failed access-token requests (`google_chat_token_unavailable`) are retried up to 5 attempts, after `Retry-After` or a 1 to 20 s backoff, with one request id per message, so a retry never posts twice. A 401 is tried once more with a new token. A wait over `limits.maxRetryAfterMs` settles `delivery_failed`. The app must be a member of the space. `notify` works after a restart with durable `checkpoints`, in a conversation that already has a turn.
- **Approvals.** The [approval card](#approvals) is a Cards v2 message whose text is escaped, so the arguments cannot format themselves. A click is honored only from the bound user in the bound conversation and thread (or a named approver at the card's destination), before `approvalTtlMs`, once. The place is the one the card was sent to: each button names it, so an approver destination needs no `threadId`, although Chat gives every message of a named space a thread. A typed `/approve` or `/deny` has no such mark, so in a named space it works only in the thread the destination names. The buttons stay visible after a decision; a second click changes nothing.
- **Access token.** The key signs a request to `oauth2.googleapis.com/token` for the `chat.bot` scope; a `token_uri` in the key file is ignored. The token is renewed 5 minutes before it expires. A refused account reports `degraded` with `ERR_PRISM_CHANNEL_AUTH`, and `running` once it works again.
- **Not supported.** Previews (`sendDrafts`), and reading inbound pictures and files: a picture, or a file without text, gets `That attachment cannot be processed by the selected agent.`; a file with text runs as a text turn.

### Email

```ts
import { connectEmail, smtpTransport } from "@arnilo/prism-hosts/channels/email";

const mail = await connectEmail(agent, {
  address: "agent@example.com",
  transport: smtpTransport({ host: "smtp.example.com", user: "agent@example.com", password: "env:SMTP_PASSWORD" }),
  checkpoints, leases,
  authorize: (input) => allowed(input.externalActorId) && { identity: identityFor(input), grantRevision: "1" },
});
// In your inbound mail hook or mailbox reader, once per message:
await mail.handleVerified({ raw, authenticated: { dmarc: "pass" } });
```

`connectEmail` is exported from this subpath only, so hosts without email do not load it or its MIME parser (`postal-mime`).

- **Receiving.** You receive the mail: an inbound-parse webhook, SES, or your own mailbox reader. Hand each raw message (a string or bytes) to `handleVerified`. There is no HTTP entry, so `handleRequest` throws, and `start()` has nothing to do. Check that the webhook request comes from your mail provider before you trust its verdict.
- **Sender authentication.** A `From` address is only text, so a mail is admitted only with proof from your mail server. `requireAuth: "dmarc"` (the default) needs `authenticated.dmarc === "pass"`. `"dkim_or_spf_aligned"` also takes a DKIM pass (`dkim: { result, domain }`, or a list) or an SPF pass (`spf: { result, domain }`) whose domain is the `From` domain or a parent of it, unless DMARC says `fail`. Anything else is denied `unauthenticated_sender`, without asking `authorize`.
- **`trustedAuthservId`.** When you leave `authenticated` out, the verdict is read from the topmost `Authentication-Results` header that carries this id; headers of other servers are ignored. Set it only when your mail server removes headers with its own id from incoming mail (RFC 8601, section 5). Otherwise a sender can write one.
- **Binding.** `externalActorId` is the lower-cased `From` address. A mail must have exactly one `From` header with exactly one plain ASCII address, and one `Message-ID`; if not, `handleVerified` answers `denied: malformed`. `eventId` and `externalConversationId` are `sha256:<hex>` digests of the sender with the message's id and with the thread's first id (from `References`, else `In-Reply-To`, else its own). So each person in a thread has a separate conversation, and naming someone else's message id leads nowhere. There is no `threadId`. Claims: `fromDomain` and `subject`.
- **Text.** The plain text is used when every text of the mail has a plain version, else the HTML as text; HTML is never rendered and nothing in it is fetched. Lines that start with `>`, the `On … wrote:` marker and everything after a signature line (`-- `) or `-----Original Message-----` are removed. Other ways to quote, such as Outlook's `From:`/`Sent:` block or a marker in another language, stay in the text. The first mail of a thread starts with its subject. A mail with no new text and no attachment is ignored. Of a body, 8 × `limits.maxInputBytes` characters are read (256 Ki by default), quoted history included; when it is longer, a note at the end of the text says so.
- **Attachments.** A picture becomes model input when the model takes images. All pictures of a mail together may hold `limits.maxAttachmentBytes` (default 1 MiB, less than one phone photo, so raise it), and there may be at most 8. A mail over that is denied `oversized` or `malformed`, and its sender gets no reply. Pictures inside the HTML, mostly logos, are left out. Other files are not read and do not count; the model is not told about them, and a mail with no text besides its subject is answered `That attachment cannot be processed by the selected agent.` Pictures wait in memory for their turn, up to 4 × `maxMessageBytes` for the whole connection; past that the oldest are dropped, and their turn gets the same answer. `maxMessageBytes` (default 10 MiB) bounds the raw mail; a larger one answers `denied: oversized`. The body is read only after the sender is proven, but before `authorize` is asked, and a mail of 10 MiB in very short lines can keep the process busy for seconds; lower the limit if strangers with a domain of their own can reach the address. Mails denied as `malformed` or `oversized` by the size of the raw message have no known sender, so `onAdmission` does not see them.
- **Replies.** A reply is one mail to the proven sender, never to a `Reply-To` or the other recipients. It carries `In-Reply-To`, `References` and `Auto-Submitted: auto-replied`. A final reply has a text part (the Markdown source) and an HTML part; `format: "plain"` sends text only. With `sendFiles`, the files are attached to the same mail. Where a thread is answered is saved in `checkpoints` after each admitted mail and is not deleted by the retention sweep. Without a durable store nothing can be sent after a restart until the next mail arrives.
- **Approvals.** The [approval card](#approvals) lists `/approve <token>` and `/deny <token>`. Send one of them as the **first line** of a reply to that mail; a command further down or in the quoted text does nothing. The default `approvalTtlMs` of five minutes is short for email, so raise it. A named approver needs a conversation of their own: use the `externalConversationId` of a mail they sent.
- **Loops.** Mail with `Auto-Submitted` other than `no`, `Precedence: bulk`, `list` or `junk`, a `List-Id`, an empty `Return-Path`, or the agent's own address is ignored: `handleVerified` answers `undefined`. At most `maxRepliesPerSenderPerHour` (default 20) mails go to one address in any hour, cards and notices included; further ones settle `delivery_failed` with `email_reply_rate_limited`. The count is kept in memory, per process.
- **`smtpTransport`.** One connection per mail to `port` 587, with STARTTLS (TLS 1.2 or later, certificate checked) and AUTH PLAIN. A server without STARTTLS gets neither the login nor the mail (`smtp_starttls_required`). Port 465 is not supported. `password` is a reference only. `timeoutMs` (default 30,000) covers the whole send, and `ca` adds a private CA. A refusal settles `delivery_failed` (`smtp_refused_<code>`) and is not retried; a connection lost after the text was sent settles `delivery_unknown`. A refused login reports `degraded` with `ERR_PRISM_CHANNEL_AUTH`.
- **Your own transport.** Any `{ send(mime, { from, to }, { signal }) }` works. Resolve once the mail is accepted, and throw `EmailNotSentError` only when it was certainly not. If it holds secret references, resolve them in `bind(resolve)` and return `{ send, secrets }`: a `send` that uses them, and their values, which are redacted. `bind` is called once per connection, so agents that share a transport keep their own login.

### WhatsApp and SMS (Twilio)

```ts
import { connectTwilio } from "@arnilo/prism-hosts/channels/twilio";

const twilio = await connectTwilio(agent, {
  accountSid: "env:TWILIO_ACCOUNT_SID",
  authToken: "env:TWILIO_AUTH_TOKEN", // a reference only; it also checks every webhook
  from: ["whatsapp:+15551234567", "+15557654321"], // one Twilio sender per channel
  webhookUrl: "https://bot.example.com/twilio",    // exactly as set in the Twilio Console
  checkpoints, leases,
  authorize: (input) => allowed(input.externalActorId) && { identity: identityFor(input), grantRevision: "1" },
});
await twilio.start(); // checks the credentials; nothing is polled
Bun.serve({ port: 8794, fetch: (request) => twilio.handleRequest(request) });
```

`connectTwilio` is exported from this subpath only, so hosts without Twilio do not load it.

- **Setup.** In the Twilio Console, set the incoming-message webhook of each sender to `webhookUrl` with HTTP `POST`. Delivery reports go to the same URL; the adapter asks for them with every message. Write each number in `from` with `+` and the country code, as Twilio does; only an SMS short code goes without. `channels` (`"whatsapp"`, `"sms"`) limits which channels are served; by default every sender in `from` is. Pass `apiKey: { sid, secret }` to send with an API key; the auth token is still needed, because Twilio signs webhooks with it.
- **Verification.** Every request needs a valid `X-Twilio-Signature`: HMAC-SHA1 under the auth token over `webhookUrl` and the sorted parameters. The URL is the configured one, never one built from the request, so it works behind a proxy. A missing or wrong signature, or another account's SID, answers 403 and admits nothing. Shared-key signatures (`HMAC_SHA256`) are not supported.
- **Cost.** Twilio and Meta charge per message, and an SMS is charged per segment (160 characters, or 70 with characters such as emoji). A reply is split at 1,600 characters into at most `maxMessagesPerReply` messages (default 10); the last one ends with `…[truncated]` when text was left out. Reply commands count too, and are never cut. A failure notice, a command reply and an approval card are each a message too.
- **Binding.** `externalConversationId` and `externalActorId` are both `whatsapp:<number>` or `sms:<number>`. A WhatsApp user who hides the number has a business-scoped id instead (`whatsapp:BR.1A2B…`). Claims: `channel`, `waId` and `externalUserId` (that id, when Twilio sends it beside a number). The same person can therefore appear under two ids; map both in `authorize`. A number can change hands, and an SMS sender can be spoofed: do not rely on it alone for sensitive actions. Without a media file or text, a message (a location, say) is ignored.
- **Deny by default.** `authorize` is required (`ChannelAuthorizeRequiredError` without it).
- **WhatsApp's 24-hour window.** WhatsApp takes a free-form message only within 24 hours of the person's last message. The time of that message is kept in `checkpoints`, written at most once a minute per conversation, and not deleted by the retention sweep. A queue of your own must pass its events through `handleVerified` (or `receiveEvent` of the raw adapter), which notes that time. Outside the window, `notify` answers `denied` with reason `outside_session_window`, unless you name an approved template: `notifyTemplate: { contentSid: "HX…", variables: (text) => ({ "1": text }) }`. Without a durable store the window counts as closed after a restart until the next message. Replies and approval cards outside the window are not sent. SMS has no window. In [admission records](#admission-audit) this denial has the reason `rejected`.
- **Approvals.** The [approval card](#approvals) ends with `/approve <token>` and `/deny <token>` commands, and must fit one message; longer arguments leave only Deny. The token is part of the message text, which Twilio stores. It works once, only from the bound number, and expires after `approvalTtlMs`.
- **Delivery.** A 429 and a 5xx answer are retried up to 5 attempts, after `Retry-After` or a backoff that starts at 1 s and stays within `limits.maxRetryAfterMs` (default 60 s). Twilio does not say whether a 5xx message was taken, so in rare cases a message can appear twice. Twilio accepts a message before it is delivered: when a delivery report says `failed` or `undelivered`, the reply becomes `delivery_failed` in the journal with Twilio's error code. `listUnresolved` then lists it, and `reconcile` sends the whole reply again. A reply already in another state, such as `delivery_unknown`, keeps it. Reports are matched to replies of the last 48 hours; a report about a reply still being sent is answered 200 and written when the send ends.
- **Webhook retries.** An event is admitted and then answered 200 with empty TwiML. A retryable admission (`capacity`, `unavailable`, `stopped`) answers 503, as does a failed delivery report that matches no reply. By default Twilio tries again only when it cannot connect: add `#rc=3&rp=5xx,ct` to the URL in the Console to have it retry a 503 as well, and to `webhookUrl` for delivery reports. The part after `#` is not signed.
- **Media.** Pictures are downloaded after the sender is authorized, for models that take images, up to `limits.maxAttachmentBytes`. The account's credentials go to `api.twilio.com` only; Twilio's redirect is followed once, without them, to `twiliocdn.com` or Twilio's S3 bucket. Voice notes and documents are not read: without text they get `That attachment cannot be processed by the selected agent.`
- **Health.** Refused credentials (401 or 403) report `degraded` with `ERR_PRISM_CHANNEL_AUTH`, and `running` once they work again. `start()` lists one message and fails on any answer but success, so a restricted API key needs read access to Messages too.
- **Not supported.** Sending files (`sendFiles`): Twilio takes media only as a public URL, so every file counts as failed. Also previews, WhatsApp buttons, Messaging Services, and Twilio regions other than US1.

## Connection Handle

`connectTelegram`, `connectSignal`, `connectSlack`, `connectDiscord`, `connectTeams`, `connectGoogleChat`, `connectTwilio`, and `connectEmail` return a `ChannelConnectionHandle`:

```ts
export interface ChannelConnectionHandle {
  handleRequest(request: Request): Promise<Response>; // signed HTTP entry
  handleVerified(update: unknown): Promise<unknown>;  // already-verified input only
  start(): Promise<void>;
  close(): Promise<void>;
  stop(): Promise<void>;
  drain(options?: { readonly deadlineMs?: number }): Promise<ChannelDrainResult>;
  health(): ChannelConnectionHealth;
  readonly runtime: ChannelConnectionRuntime; // prune, listUnresolved, reconcile, notify, diagnostics, sweep
}
```

- `handleRequest(request)`: the signed HTTP entry for the Slack Events API (`signingSecret`), Discord Interactions (`publicKey`), the Telegram webhook (`webhookSecret`) and the Teams messaging endpoint (always verified), the Google Chat endpoint (always verified). The signature, token or secret is checked before the body is parsed; without one configured every request answers `401`. Signal has no HTTP entry and answers `404`; email has none and throws. Mount this for anything that arrives from the network. Anything but a `Request` throws `TypeError`.
- `handleVerified(update)`: **trusted input.** Admits a pre-parsed `ChannelInboundEvent` or a raw platform payload (a Slack event or `block_actions` body, a Discord Gateway dispatch `{ t, d }`, a Teams activity, whose `serviceUrl` is then trusted, a Google Chat event, a Telegram update, a signal-cli notification, a mail as `{ raw, authenticated }`) to the runtime queue and returns an admission result. No signature check runs: the name is the caller's assertion that the input already passed the platform's verification (your own receiver, a queue fed by a verified endpoint, a test). Never pass webhook JSON from an unauthenticated source here. A `Request` throws `TypeError`. `authorize` still runs on every event.
- `start()`: begins polling or socket subscription (Discord: opens the Gateway and resolves on READY; Teams, Google Chat and Twilio: only checks the app credentials; email: nothing to do).
- `drain()`: waits for all in-flight turns and reply deliveries to settle. With a connection `lifecycle`, the shared `drain()` does the same and new admissions are refused; `close()` drains it first.
- `close()` / `stop()`: closes network listeners and shuts down the channel runtime cleanly.
- `health()`: the receiver's state, `{ state, since, lastError? }`. Every change is also passed to the `onStateChange(health)` connect option (a throwing listener is ignored).
- `runtime`: the connection's runtime operations: `listUnresolved` and `reconcile` (recovery), `notify` (a host notice to a binding; see below), `diagnostics()`, and journal retention (`prune`, `sweep`). See [Journal retention](#journal-retention).

### Notify

`runtime.notify({ identity, connectionId, externalConversationId, threadId?, notifyId, text })` sends one notice to one bound route and never starts a run. The route must be bound to `identity`'s ownership scope. With a state store, the runtime also reads the owner's stored bindings, so a notice works after a restart before the user writes again. When the pair has more than one bound route for that owner (two actors in one conversation or thread map to the same identity, or two aliases), notify answers `{ status: "denied", reason: "ambiguous_route" }` and sends nothing; pass a `threadId` or bind the actors to different identities. The grant must opt in with `notifications: true`, and `notifyId` deduplicates.

### Connection health

| State | When |
| --- | --- |
| `stopped` | Before `start()`, after `close()`, and after a failure the receiver cannot recover from. |
| `starting` | While `start()` runs. |
| `running` | Receiving (for an Events-API-only Slack or a webhook-only Telegram, after `start()`). |
| `degraded` | Recovering from a transient failure; it returns to `running` by itself. |

`lastError.code` names the failure; `lastError.message` passes the channel redactor.

- **Telegram**: a 401/403 from `getUpdates` stops polling (`stopped`, `ERR_PRISM_CHANNEL_AUTH`). A failed receiver-lease renewal no longer ends polling: the handle is `degraded` (`ERR_PRISM_CHANNEL_LEASE`), no update is fetched, and the lease is renewed or re-acquired with jittered backoff from 1 s doubling to 60 s, then `running`. A poll loop that throws reports `stopped` (`ERR_PRISM_CHANNEL_RECEIVER_FAILED`).
- **Discord**: a dropped Gateway connection is `degraded` (`ERR_PRISM_CHANNEL_DISCONNECTED`) until READY or RESUMED. Every connection, first or reconnect, must reach Hello and READY within `readyTimeoutMs` (default 30,000); a reconnect that does not is dropped and retried. A fatal close after READY is `stopped` with the close code in the message (`ERR_PRISM_CHANNEL_AUTH` for 4004).
- **Slack** (Socket Mode): a dropped socket is `degraded` until a new one opens.
- **Teams**: refused app credentials are `degraded` (`ERR_PRISM_CHANNEL_AUTH`) until Microsoft accepts them again.
- **Email**: a refused SMTP login is `degraded` (`ERR_PRISM_CHANNEL_AUTH`) until a mail goes out again.
- **Google Chat**: a refused service account is `degraded` (`ERR_PRISM_CHANNEL_AUTH`) until Google accepts it again.
- **Twilio**: refused credentials are `degraded` (`ERR_PRISM_CHANNEL_AUTH`) until Twilio accepts them again.
- **Signal**: a daemon disconnect is `degraded` while the adapter reconnects; a lost receiver lease is `stopped` (`ERR_PRISM_CHANNEL_LEASE`).
- A failed `start()` throws as before and leaves `stopped` with `ERR_PRISM_CHANNEL_RECEIVER_FAILED`. `close()` after a failure keeps that failure in `lastError`.
- The raw adapters (`createTelegramAdapter`, `createDiscordAdapter`, `createSlackAdapter`, `createSignalAdapter`, `createTeamsAdapter`, `createGoogleChatAdapter`, `createTwilioAdapter`, `createEmailAdapter`) take the same reports as an `onReceiverState(state, error?)` option.

```ts
const handle = await connectTelegram(agent, { token, authorize, onStateChange: (h) => log.warn("telegram", h) });
handle.health(); // { state: "running", since: "2026-12-05T10:00:00.000Z" }
```

Durable state is one option: `checkpoints`. Bindings, the operation and delivery journals, approvals and HostUi pairings all live there; without it each connection keeps them in memory and loses them on restart. There is no separate state, journal, approval or pairing store option. A pairing's expiry is set where the host creates it (`createChannelPairingStore({ checkpoints }).create({ ttlMs })`). Every connection also takes `leases` (per-binding fencing, and Telegram's and Signal's receiver lease); Telegram and Signal take `cursorOwnership`, the service scope of the poll cursor and receiver lease, separate from user bindings.

### Journal retention

Every admitted event writes an operation record and a reply record (up to `maxResponseBytes` of reply text) to `checkpoints`, and approvals and pairings write control tokens. Nothing deletes them on the message path. Settled records older than `limits.retentionDays` (default 7) are deleted by:

- `handle.runtime.sweep({ before?, limit?, signal? })`: a host operation across every ownership scope. It reads the journal in pages of `limit` (default 500) until each namespace is read to the end, and returns `{ scanned, deleted, retained, pages, complete }` (`complete: false` after an abort or an unreadable page; run it again). `before` replaces the retention cutoff. It is never reachable from chat.
- `limits.retentionSweepMs`: runs `sweep()` on that interval (default off; a run is skipped while the previous one is still going). Leave it off if the host keeps records for audit. Cost: one listing per page of 500 and one delete per expired record, against the checkpoint store.
- `handle.runtime.prune({ identity, cursor? })`: the same rule in one caller's scope, one page per namespace per call; pass `nextCursor` back until it is absent. A record under a legal hold is kept and counted as `retained`. Approval tokens for named approvers belong to no user's scope, so only `sweep` deletes them.

Retention never deletes unresolved work: an `accepted`/`executing` operation, a reply that is not settled (`pending`, `delivery_unknown`) and the operation it belongs to, or a suspended binding. `listUnresolved({ identity, cursor? })` returns `{ items, nextCursor? }`, newest first, and lists only the caller's exact ownership scope.

```ts
const handle = await connectTelegram(agent, { token, authorize, checkpoints });
setInterval(() => void handle.runtime.sweep({ limit: 500 }), 3_600_000); // or limits: { retentionSweepMs: 3_600_000 }
```

The in-memory checkpoint store (`createMemoryCheckpointStore`, used when no `checkpoints` is given) honors ownership, `limit`, `order` and cursors like the SQLite and Postgres stores.

## Security & Failure Containment

- **Fail-closed authentication**: unverified identities and foreign approval callbacks are immediately rejected; an expired callback from the bound actor (or a named approver) only sends the card again, bound to the same person and place.
- **Required configuration**: `authorize` is required for `connectTelegram`, `connectSignal`, `connectTeams`, `connectGoogleChat`, `connectTwilio` and `connectEmail` (`ChannelAuthorizeRequiredError`, `ERR_PRISM_CHANNEL_AUTHORIZE_REQUIRED`, thrown before any token resolution or network call), `webhookSecret` is required for Telegram's `handleRequest(request)` (`401` otherwise), and `policy` is required for `connectSignal` (`ChannelPolicyRequiredError`, `ERR_PRISM_CHANNEL_POLICY_REQUIRED`, thrown before the account ref is resolved). There is no allow-all default.
- **Failure notices**: a failed turn tells the chat only `Something went wrong; the request was not completed. Reference: <id>`. The redacted error goes to the agent's host logger (`createAgent({ host: { log } })`) as `channel turn failed` with the same `correlationId`, plus `connectionId` and `operationId`. Without a host logger the error is not kept.
- **Trusted input is named**: `handleVerified(update)` runs no signature check, so only already-verified input goes there; network requests go to `handleRequest(request)`.
- **Secret redaction**: bot tokens and credentials are automatically registered with the agent's secret redactor and redacted from logs, traces, and outgoing chat replies.
- **Retried attempts in previews**: `onAssistantDelta` previews are cumulative per run; a provider attempt that ends with `error` drops its text, so the next preview restarts from the retried attempt ([Events](../../../docs/events.md#failed-attempts)).
- **No agent construction**: the channel host library never calls `createAgent` internally; the host constructs the `Agent` and passes it in.

## Examples

- [examples/telegram-agent.ts](../../../examples/telegram-agent.ts) — Telegram bot with polling and webhook mounting.
- [examples/channel-slack.ts](../../../examples/channel-slack.ts) — Slack Events API, signed requests, and an approval button on a scripted Web API.
- [examples/channel-discord.ts](../../../examples/channel-discord.ts) — Discord Gateway handshake, a mention, and a sender-bound approval button on a scripted Gateway and REST API.
- [examples/channel-teams.ts](../../../examples/channel-teams.ts) — Teams JWT check, a channel mention, and an Adaptive Card approval on a scripted Microsoft.
- [examples/channel-google-chat.ts](../../../examples/channel-google-chat.ts) — Google Chat token check, a mention in a space, and a card approval on a scripted Google.
- [examples/channel-email.ts](../../../examples/channel-email.ts) — a forged mail refused, an authenticated one answered in its thread, and an approval by reply, with a recording transport.
- [examples/channel-twilio.ts](../../../examples/channel-twilio.ts) — Twilio signature check, a WhatsApp message, an `/approve` reply, and a delivery report on a scripted Twilio.
- [examples/signal-agent.ts](../../../examples/signal-agent.ts) — Signal adapter over signal-cli.
- [examples/messaging-agent.ts](../../../examples/messaging-agent.ts) — SQLite-backed network-free demo.
- examples/messaging-outbox.ts — PostgreSQL ERP-outbox composition.
