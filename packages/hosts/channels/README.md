# @arnilo/prism-hosts/channels

Host library connecting one Prism `Agent` to Telegram, Signal, Slack, and Discord messaging channels without building another agent runtime, conversation store, or turn queue.

## Overview

- **One Agent per connection** — `connectTelegram(agent, options)`, `connectSignal(agent, options)`, `connectSlack(agent, options)`, and `connectDiscord(agent, options)` bind one host-configured Prism `Agent` directly to chat transports. Each inbound conversation binds to `agent.session({ id })` in the channel state store and runs turns through `session.run(text, { interactive: false })`. Each turn and each approval resume opens that session for its run and closes the handle in `finally`, so open session handles are bounded by active runs (with the kernel's last-handle rule, closing a turn's handle never ends another handle's session). A resume holds one `limits.maxActiveSessions` slot like a new turn.
- **Durable journal** — bindings, `/new` generations, admission deduplication, claims, and staged replies live in host-owned checkpoint and lease stores. Recovery is explicit via `reconcile()`, never an uncoordinated replay. The binding's leaf follows the session after every run, suspended and resumed ones included; a turn whose stored leaf is behind the session's tip (another writer appended) runs once more at the tip, before any model call. A `resolveBinding` `leafId` is a branch point for the binding's first turn. The package declares the two store shapes it accepts locally (`src/checkpoint-contract.ts`, not re-exported) instead of depending on the workflows engine that owns the `checkpoints`/`leases` services.
- **Durable approvals** — when a tool call suspends the run (`RunResult.pending`), opaque one-use controls bind the decision to the external sender, conversation, and expiry. Telegram renders inline callback buttons; Slack renders Block Kit buttons; Discord renders message-component buttons; Signal renders `/approve <token>` and `/deny <token>` commands. The user's reply maps directly to `session.resume(decisions, { interactive: false })`. Controls live `approvalTtlMs` (five minutes by default). A click on an expired control from the bound actor, in the bound conversation and thread, under the same principal and grant revision, while the run still waits on that decision, re-issues fresh controls ("That approval expired; here it is again.") without resuming the run; the expired token is retired, so one stale click re-issues once. An expired click from anyone else stays a silent `rejected`. While a decision is pending, other messages get "A previous request is awaiting a decision. Answer it, or send /cancel to drop it."
- **Commands** — `/help`, `/status`, `/new`, and `/cancel` are the only commands (`/cancel` stops the current request, cancels queued ones, or drops a decision that is pending). A message is a command only when its first token, after stripping one `@<bot>` suffix, is one of these names; any other text that starts with `/` ("/etc/hosts is not resolving, why?") is an ordinary turn. When the adapter knows its bot username (Telegram polling reads it from `getMe` and sets `ChannelInboundEvent.botUsername`), a command addressed to another bot (`/status@other_bot`) is ignored with `unsupported: unknown_command`, no reply and no turn.
- **Ref-only credentials** — Telegram bot tokens, the Telegram `webhookSecret`, and Signal account credentials MUST be references (`env:<VAR>` or `keyring:<KEY>`), resolved through the agent's assigned credentials slot (`AgentConfig.slots.credentials`, else the kernel's `env:` resolver). Literal credentials fail immediately at connection time with `ChannelTokenLiteralError` (`ERR_PRISM_CHANNEL_TOKEN_LITERAL`). The low-level `createTelegramAdapter` / `createTelegramWebhookHandler` take `botToken` and `webhookSecret` as a `ChannelSecretSource` (`() => Promise<string>`), never a literal string. Tokens and webhook secrets never leak into delivered messages, errors, or diagnostics.
- **Deny by default** — transport inputs are never trusted implicitly. Inbound updates pass through host authorization (`authorize`), verified principal identity, and ownership scopes before any session work begins. `connectTelegram` and `connectSignal` throw `ChannelAuthorizeRequiredError` (`ERR_PRISM_CHANNEL_AUTHORIZE_REQUIRED`) without an `authorize` function; `connectSlack` and `connectDiscord` deny every sender without one; `createChannelRuntime` without one denies every event with reason `no_authorizer`. A Telegram `handleRequest(request)` without `webhookSecret` answers `401` and reads no body, so an unsigned POST cannot forge a sender id. Attachments are downloaded, transcribed (`transcribe`) or extracted (`extractDocumentText`) only after admission authorizes the sender and routes the turn: Telegram passes the work to the runtime as `ChannelAdmitOptions.prepare`, which `admit` calls at most once, and never for a denied, duplicate, command or approval event.
- **Telegram ingress** — the signed webhook takes no receiver lease: concurrent deliveries (Telegram's `max_connections`) are admitted at once, and the runtime deduplicates by `update_id`. Polling holds the receiver lease and refuses to start while a webhook is set. A poll batch admits up to `maxConcurrentAdmissions` chats at once (`connectTelegram` uses `limits.maxActiveSessions`, default 4), each chat in update order, so one slow transcription does not hold up other chats. An update whose admission is retryable (`capacity`, `unavailable`, `stopped`) is parked in memory with its prepared media and retried every second, behind it its chat's later updates; the offset advances past it, so the callback acknowledgement, download and transcription are not repeated. Parked updates are lost if the process stops before they are admitted (Telegram has already been told they were received). At 1,000 parked updates the poller stops advancing its offset and re-polls instead.
- **Streaming previews** — opt-in drafts (`sendDrafts: true`) forward partial text through Telegram `sendMessageDraft` previews while the turn is generating. Previews are never journaled and never replace the final reply. The runtime calls `onAssistantDelta` at most once per `limits.previewIntervalMs` (default 250 ms; `0` previews every delta) and once when the run's stream ends, each time with the whole answer so far, redacted. Each private chat keeps its own latest partial, so concurrent chats never overwrite each other's preview.
- **Delivery and rate limits** — a run releases its slot (`limits.maxActiveSessions`) when it settles, before its reply is sent, so a slow or rate-limited send holds only its own route: the route's next turn starts after the reply is delivered or settled, and other routes keep running. Telegram waits out a 429's `retry_after` only up to `limits.maxRetryAfterMs` (default 60,000 ms, 5 attempts); a longer flood-control wait settles the reply `delivery_failed` at once, with reason `telegram_rate_limited:retry_after_<seconds>s`, for `reconcile` to resend later. Slack and Discord use the same cap and the same rule (`slack_rate_limited:retry_after_<seconds>s`, `discord_rate_limited:retry_after_<seconds>s`); a Discord route blocked past the cap is refused without a request.
- **Long replies** — a reply longer than one platform message (Telegram 3,500 characters, Slack 40,000 or 3,000 with buttons, Discord and Signal 2,000) is split into several messages. A split falls at a paragraph break, else a line break, else a space, and never inside a code point. A fenced code block (```` ``` ```` or `~~~`) is never split when it fits one message; it moves whole to the next message. A block longer than one message is split between its lines, and each part is closed and reopened with the block's own opener line (```` ```ts ````), so every message renders as valid code.
- **Bounded attachments** — attachments carry identifiers only (kinds, transport file IDs, byte counts), never raw bodies or URLs. Inbound voice and document text resolve through host transcribe and extraction hooks before admission.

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

- **Setup.** Create a Slack app with the bot scopes `app_mentions:read`, `chat:write`, and `im:history`, and subscribe to the `app_mention` and `message.im` bot events. For the Events API, point Event Subscriptions and Interactivity at the mounted handler. For Socket Mode, enable it and pass an app-level token with `connections:write` instead; no public URL is needed. Both transports feed one parser.
- **Verification.** Over HTTP every request is checked before its body is parsed: `X-Slack-Signature` must be the HMAC-SHA256 of `v0:<timestamp>:<raw body>` under the signing secret, compared in constant time, and the timestamp must be within 5 minutes. Anything else answers 401, including every request when no `signingSecret` is configured. The `url_verification` challenge is answered only when signed. Socket Mode trusts the socket opened with the app token.
- **Acknowledgement.** The capability is `acknowledgement: "deadline"`: each event is admitted (authorized and claimed in the journal) and then acknowledged, within Slack's 3-second rule. A retryable admission (`capacity`, `unavailable`, `stopped`) answers 503, or leaves the Socket Mode envelope unacknowledged, so Slack redelivers.
- **Routes.** The runtime holds at most `limits.maxRoutes` conversation routes in memory (default 1,000; every Slack thread is one). When the map is full, the least recently used idle route whose state can be rebuilt (from its journal binding, or re-derived from the event when there is no journal) is evicted, so `capacity` means every route is busy, suspended, or holds state that lives only in memory.
- **Events.** Only `app_mention` and direct messages (`message` with `channel_type: "im"`) start turns. Events with `bot_id` or any `subtype` other than `file_share` (edits, joins, the bot's own messages) are ignored. Events deduplicate on `event_id`, so a Slack retry runs once; a button click deduplicates on message ts + action ts + user.
- **Binding.** `externalConversationId` is `<team>:<channel>`, where `<team>` is the installing workspace, and `externalActorId` is `<userTeamId>:<user>`. Claims: `teamId` (the installing workspace), `userTeamId` (the sender's own team: the event's `user_team`, else the installing team), `enterpriseId` (the Enterprise Grid org, when there is one), `isExternalShared` (true in a Slack Connect channel, or for a sender whose team is not the installing one), and `channelType`. A Slack Connect guest from another organization who mentions the bot in a shared channel carries their own `userTeamId` and `isExternalShared: true`, so authorize on `userTeamId`: a check on `teamId` alone admits the guest. A mention starts (or continues) a thread on its message, and each thread is its own session. A DM is one session unless the user replies in a thread. A follow-up in a channel thread must mention the bot again. Slack treats a leading `/` as a slash command, so `!new`, `!status`, `!cancel`, `!help`, and `!answer` are accepted for the runtime commands.
- **Deny by default.** `authorize` is required. Without it every event is denied; Slack never falls back to the runtime's open default.
- **Replies.** Replies post in the bound thread with `chat.postMessage`, split at 40,000 characters (3,000 when buttons are attached, the Block Kit section limit), with `&`, `<`, and `>` escaped so model text cannot ping `@channel` or forge links, and with link unfurling off. A 429 is waited out for its `Retry-After` (up to `limits.maxRetryAfterMs`, 5 attempts; a longer wait settles `delivery_failed`); delivery is journaled and reconciled like Telegram's.
- **Approvals.** The decision the runtime presents renders as Allow once / Deny buttons. A click is honored only from the bound user in the bound conversation and thread, before `approvalTtlMs`, once.
- **Previews.** With `sendDrafts: true`, one preview message shows the tail of the answer, updated with `chat.update` at most once per `draftIntervalMs` (default 1,000). It is deleted with `chat.delete` after the reply settles, delivered or not. A preview write that fails is dropped.
- **Files.** A message with files (`subtype: "file_share"`, or a mention with `files`) is a turn whose attachments carry the Slack file id, MIME type, size and name, never `url_private`; up to 8 files. Images reach the model only when it declares image input and the host passes `fetchAttachment` (for example `files.info` plus a download with the bot token, which needs `files:read`). Otherwise the chat gets `That attachment cannot be processed by the selected agent.` and no model call is made; a document with a caption runs as a text turn.
- **Not supported.** Thread replies without a mention are not admitted.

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

- **Setup.** Create an application with a bot, enable the privileged **Message Content** intent in the developer portal, and invite the bot with the `Send Messages`, `Read Message History`, and `Send Messages in Threads` permissions. The connection identifies with `GUILD_MESSAGES`, `DIRECT_MESSAGES`, and `MESSAGE_CONTENT` (`DISCORD_GATEWAY_INTENTS`). Without Message Content, guild text arrives empty except for mentions.
- **Gateway.** `start()` reads `GET /gateway/bot`, connects to Gateway v10, and resolves on READY. The client sends the first heartbeat after `heartbeat_interval × jitter`, treats a missed ACK as a dead connection, and resumes on `resume_gateway_url` with the last sequence. It resumes on op 7, identifies afresh on op 9 with `d: false` (or close 4007/4009), and reconnects with backoff (1 s doubling to 30 s). A fatal close (4004 bad token, 4014 intents not enabled, and the other 401x codes) stops reconnecting; before READY it rejects `start()`. The only periodic work is the heartbeat.
- **Interactions.** Component clicks arrive over the Gateway by default and are acknowledged with `DEFERRED_UPDATE_MESSAGE` (callback type 6) on the interaction callback route, alongside admission and within Discord's 3-second deadline. With an Interactions Endpoint URL configured, pass `publicKey` (hex, or an `env:`/`keyring:` ref) and mount `handleRequest(request)`: each request is verified with Ed25519 over `X-Signature-Timestamp` + raw body before parsing (and refused outside a 5-minute window), PING answers PONG, and the HTTP response carries the type 6 acknowledgement. Without `publicKey` every request answers 401.
- **Messages.** Guild messages start turns only when they mention the bot; DMs always do. The bot's own messages are always ignored; messages from other bots, system users, and webhooks are ignored unless `allowBots: true`. Only default and reply messages are read. Messages deduplicate on the message id and clicks on the interaction id.
- **Binding.** `externalConversationId` is `<guild>:<channel>` (or `dm:<channel>`) and `externalActorId` is the Discord user id; `claims.guildId` and `claims.channelType` carry the rest. A Discord thread is its own channel, so each thread is its own session. Leading bot mentions are stripped, and `!new`, `!status`, `!cancel`, `!help`, and `!answer` work alongside the `/` forms.
- **Deny by default.** `authorize` is required. Without it every event is denied; Discord never falls back to the runtime's open default.
- **Replies.** Replies post in the bound channel, split at 2,000 characters (see Long replies), with `allowed_mentions: { parse: [] }` so model text cannot ping `@everyone`, and with embeds suppressed. Per-route rate-limit buckets are honored: an exhausted bucket (`X-RateLimit-Remaining: 0`) blocks its route until `X-RateLimit-Reset-After`, and a 429 blocks its route (or every route when `global`) for `retry_after` before the send is retried (up to `limits.maxRetryAfterMs`, 5 attempts; a longer wait settles `delivery_failed`). Delivery is journaled and reconciled like Telegram's.
- **Approvals.** The decision the runtime presents renders as Allow once / Deny buttons. A click is honored only from the bound user in the bound conversation, before `approvalTtlMs`, once.
- **Previews.** With `sendDrafts: true`, one preview message shows the tail of the answer, edited at most once per `draftIntervalMs` (default 1,000) and deleted after the reply settles, delivered or not.
- **Not supported.** Slash commands, attachments, and sharding. Two processes connected with the same bot both receive every event; the runtime's journal admits each message once.

## Connection Handle

`connectTelegram`, `connectSignal`, `connectSlack`, and `connectDiscord` return a `ChannelConnectionHandle`:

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

- `handleRequest(request)`: the signed HTTP entry for the Slack Events API (`signingSecret`), Discord Interactions (`publicKey`) and the Telegram webhook (`webhookSecret`). The signature or secret is checked before the body is parsed; without one configured every request answers `401`. Signal has no HTTP entry and answers `404`. Mount this for anything that arrives from the network. Anything but a `Request` throws `TypeError`.
- `handleVerified(update)`: **trusted input.** Admits a pre-parsed `ChannelInboundEvent` or a raw platform payload (a Slack event or `block_actions` body, a Discord Gateway dispatch `{ t, d }`, a Telegram update, a signal-cli notification) to the runtime queue and returns an admission result. No signature check runs: the name is the caller's assertion that the input already passed the platform's verification (your own receiver, a queue fed by a verified endpoint, a test). Never pass webhook JSON from an unauthenticated source here. A `Request` throws `TypeError`. `authorize` still runs on every event.
- `start()`: begins polling or socket subscription (Discord: opens the Gateway and resolves on READY).
- `drain()`: waits for all in-flight turns and reply deliveries to settle.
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
- **Signal**: a daemon disconnect is `degraded` while the adapter reconnects; a lost receiver lease is `stopped` (`ERR_PRISM_CHANNEL_LEASE`).
- A failed `start()` throws as before and leaves `stopped` with `ERR_PRISM_CHANNEL_RECEIVER_FAILED`. `close()` after a failure keeps that failure in `lastError`.
- The raw adapters (`createTelegramAdapter`, `createDiscordAdapter`, `createSlackAdapter`, `createSignalAdapter`) take the same reports as an `onReceiverState(state, error?)` option.

```ts
const handle = await connectTelegram(agent, { token, authorize, onStateChange: (h) => log.warn("telegram", h) });
handle.health(); // { state: "running", since: "2026-12-05T10:00:00.000Z" }
```

Durable state is one option: `checkpoints`. Bindings, the operation and delivery journals, approvals and HostUi pairings all live there; without it each connection keeps them in memory and loses them on restart. There is no separate state, journal, approval or pairing store option. A pairing's expiry is set where the host creates it (`createChannelPairingStore({ checkpoints }).create({ ttlMs })`). Every connection also takes `leases` (per-binding fencing, and Telegram's and Signal's receiver lease); Telegram and Signal take `cursorOwnership`, the service scope of the poll cursor and receiver lease, separate from user bindings.

### Journal retention

Every admitted event writes an operation record and a reply record (up to `maxResponseBytes` of reply text) to `checkpoints`, and approvals and pairings write control tokens. Nothing deletes them on the message path. Settled records older than `limits.retentionDays` (default 7) are deleted by:

- `handle.runtime.sweep({ before?, limit?, signal? })`: a host operation across every ownership scope. It reads the journal in pages of `limit` (default 500) until each namespace is read to the end, and returns `{ scanned, deleted, retained, pages, complete }` (`complete: false` after an abort or an unreadable page; run it again). `before` replaces the retention cutoff. It is never reachable from chat.
- `limits.retentionSweepMs`: runs `sweep()` on that interval (default off; a run is skipped while the previous one is still going). Leave it off if the host keeps records for audit. Cost: one listing per page of 500 and one delete per expired record, against the checkpoint store.
- `handle.runtime.prune({ identity, cursor? })`: the same rule in one caller's scope, one page per namespace per call; pass `nextCursor` back until it is absent.

Retention never deletes unresolved work: an `accepted`/`executing` operation, a reply that is not settled (`pending`, `delivery_unknown`) and the operation it belongs to, or a suspended binding. `listUnresolved({ identity, cursor? })` returns `{ items, nextCursor? }`, newest first, and lists only the caller's exact ownership scope.

```ts
const handle = await connectTelegram(agent, { token, authorize, checkpoints });
setInterval(() => void handle.runtime.sweep({ limit: 500 }), 3_600_000); // or limits: { retentionSweepMs: 3_600_000 }
```

The in-memory checkpoint store (`createMemoryCheckpointStore`, used when no `checkpoints` is given) honors ownership, `limit`, `order` and cursors like the SQLite and Postgres stores.

## Security & Failure Containment

- **Fail-closed authentication**: unverified identities and foreign approval callbacks are immediately rejected; an expired callback from the bound actor only re-issues controls bound to that same actor, conversation, thread, principal and grant revision.
- **Required configuration**: `authorize` is required for `connectTelegram` and `connectSignal` (`ChannelAuthorizeRequiredError`, `ERR_PRISM_CHANNEL_AUTHORIZE_REQUIRED`, thrown before any token resolution or network call), `webhookSecret` is required for Telegram's `handleRequest(request)` (`401` otherwise), and `policy` is required for `connectSignal` (`ChannelPolicyRequiredError`, `ERR_PRISM_CHANNEL_POLICY_REQUIRED`, thrown before the account ref is resolved). There is no allow-all default.
- **Failure notices**: a failed turn tells the chat only `Something went wrong; the request was not completed. Reference: <id>`. The redacted error goes to the agent's host logger (`createAgent({ host: { log } })`) as `channel turn failed` with the same `correlationId`, plus `connectionId` and `operationId`. Without a host logger the error is not kept.
- **Trusted input is named**: `handleVerified(update)` runs no signature check, so only already-verified input goes there; network requests go to `handleRequest(request)`.
- **Secret redaction**: bot tokens and credentials are automatically registered with the agent's secret redactor and redacted from logs, traces, and outgoing chat replies.
- **Retried attempts in previews**: `onAssistantDelta` previews are cumulative per run; a provider attempt that ends with `error` drops its text, so the next preview restarts from the retried attempt ([Events](../../../docs/events.md#failed-attempts)).
- **No agent construction**: the channel host library never calls `createAgent` internally; the host constructs the `Agent` and passes it in.

## Examples

- [examples/telegram-agent.ts](../../../examples/telegram-agent.ts) — Telegram bot with polling and webhook mounting.
- [examples/channel-slack.ts](../../../examples/channel-slack.ts) — Slack Events API, signed requests, and an approval button on a scripted Web API.
- [examples/channel-discord.ts](../../../examples/channel-discord.ts) — Discord Gateway handshake, a mention, and a sender-bound approval button on a scripted Gateway and REST API.
- [examples/signal-agent.ts](../../../examples/signal-agent.ts) — Signal adapter over signal-cli.
- [examples/messaging-agent.ts](../../../examples/messaging-agent.ts) — SQLite-backed network-free demo.
- examples/messaging-outbox.ts — PostgreSQL ERP-outbox composition.
