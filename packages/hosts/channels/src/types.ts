// Plan 079 Task 2: transport-neutral channel contracts. Frozen symbol names come from the
// Task 1 review (docs/history/079-messaging-primitive-review.md); option fields may grow in
// later tasks without renaming. Nothing here resolves credentials, reads the environment,
// opens sockets or starts a listener — hosts compose adapters and call `admit`.
import { OwnershipScope, PendingDecision, SecretRedactor } from "@arnilo/prism";
import type { HostLifecycle } from "@arnilo/prism-hosts/kit";
import type { ChannelAdmissionRecord } from "./admission-audit.js";
import type { CheckpointStore, LeaseStore } from "./checkpoint-contract.js";
import type { AgentIdentity } from "./identity.js";
import type { ChannelSecretSource } from "./secret-ref.js";
import type { ChannelSharedOwnershipInput, ChannelThreadSessions } from "./shared-thread.js";
/** What the host is being asked to authorize for one inbound event. */
export type ChannelAction = "message" | "command" | "approval" | "notify";

/** Bounded denial reasons. Never carries message text or transport payloads. */
export type ChannelDenialReason =
  | "malformed"
  | "oversized"
  | "rejected"
  | "revoked"
  | "authorization_failed"
  /** The runtime was created without an `authorize` function: every sender is refused. */
  | "no_authorizer"
  | "capacity"
  | "stopped"
  | "awaiting_decision"
  /** The event's Slack workspace has no installation (`connectSlack({ installations })`). */
  | "unknown_installation"
  /** The mail server's verdict does not prove the `From` address of a mail (`connectEmail`). */
  | "unauthenticated_sender"
  /** A WhatsApp notice more than 24 hours after the person's last message, without a template (`connectTwilio`). */
  | "outside_session_window"
  /** `notify` found more than one bound route for the pair (several actors or aliases): it never guesses. */
  | "ambiguous_route"
  /** The durable journal is configured but unavailable; admission fails closed instead of running unclaimed. */
  | "unavailable";

/** Bounded unsupported reasons for authorized humans (no model call). */
export type ChannelUnsupportedReason =
  | "unknown_command"
  | "invalid_argument"
  | "unknown_alias"
  | "unsupported_media"
  /** A `followUp` event in a thread that has no conversation yet: ignored without a reply. */
  | "unbound_thread";

export type ChannelAdmissionStatus = "accepted" | "denied" | "unsupported";

/** Admission outcome returned before the transport acknowledges receipt. */
export interface ChannelAdmission {
  readonly status: ChannelAdmissionStatus;
  readonly reason?: ChannelDenialReason | ChannelUnsupportedReason;
  /** Stable operation id for correlation; present on accepted ordinary turns. */
  readonly operationId?: string;
  /** True when this exact connection + event id was already admitted in-process. */
  readonly duplicate?: boolean;
}

export interface ChannelCapabilities {
  /**
   * Telegram advances a poll offset; Signal has no transport acknowledgment step; Slack (and
   * Discord) acknowledge each delivery within a platform deadline after `admit` settles.
   */
  readonly acknowledgement: "telegram_offset" | "none" | "deadline";
  readonly controls: "callback" | "command";
  /** Platform text ceiling for one outbound message, in UTF-16 code units. */
  readonly maxTextCodeUnits: number;
  /**
   * Largest approval card, which is always one message. Absent: 2,000. A card that does not fit is sent without its
   * arguments and without an Allow control.
   */
  readonly maxCardCodeUnits?: number;
  /** A card's length as this platform counts it, markup and escapes included (default: its UTF-16 length). */
  readonly cardCodeUnits?: (text: string) => number;
}

/** One parsed inbound transport event. Transport fields are never authority. */
/** One opaque, transport-parsed approval action. The token never selects a session or agent. */
export interface ChannelApprovalControl {
  readonly token: string;
  readonly outcome: ChannelApprovalOutcome;
}

export type ChannelApprovalOutcome = "allow_once" | "reject_once";

export interface ChannelInboundEvent {
  readonly connectionId: string;
  /** Stable platform conversation key (chat id, Signal conversation/service id). */
  readonly externalConversationId: string;
  /** Stable platform actor key (Telegram user id, Signal service id/UUID) — never a display name. */
  readonly externalActorId: string;
  /** Transport acknowledgment unit: Telegram `update_id`, signal-cli envelope timestamp/id. */
  readonly eventId: string;
  readonly text: string;
  /**
   * Media the transport observed on this event: identifiers only, never bytes. Bytes exist only for
   * the duration of one bounded adapter fetch (or one `ChannelRuntimeOptions.fetchAttachment`
   * call) and are never journaled, logged, or retained on disk.
   */
  readonly attachments?: readonly ChannelAttachmentRef[];
  /** Opaque transport control parsed by the adapter; never becomes model input. */
  readonly approval?: ChannelApprovalControl;
  /** Transport thread id (Telegram forum topic / group reply thread). It is part of the session and reply-binding key. */
  readonly threadId?: string;
  /**
   * Set by an adapter on a thread message that did not address the bot. The runtime admits it only when the
   * thread already has a conversation (the sender's own, or the shared one), else ignores it.
   */
  readonly followUp?: boolean;
  /**
   * The receiving bot's username, when the adapter knows it (Telegram `getMe`). A `/command@<name>`
   * addressed to any other name is ignored; without it, one `@<name>` suffix is stripped.
   */
  readonly botUsername?: string;
  readonly receivedAt?: string;
  /** Untrusted transport fields for host authorization context only. */
  readonly claims?: Readonly<Record<string, unknown>>;
}

/** Modality of one transport attachment reference. `image` is the only kind that can become model input. */
export type ChannelAttachmentKind = "image" | "document" | "voice";

/** One attachment *reference* on an inbound event: never the bytes, never a URL, never model-selected. */
export interface ChannelAttachmentRef {
  readonly kind: ChannelAttachmentKind;
  /** Transport file handle (Telegram `file_id`). Only the current event's refs are ever fetched. */
  readonly transportFileId: string;
  readonly mimeType?: string;
  readonly byteLength?: number;
  readonly fileName?: string;
}

/** Bounded bytes returned by one attachment fetch; they never enter the journal or a reply. */
export interface ChannelAttachmentBytes {
  readonly bytes: Uint8Array;
  readonly mimeType?: string;
  readonly fileName?: string;
}

export interface ChannelAuthorizeInput {
  readonly connectionId: string;
  readonly externalConversationId: string;
  readonly externalActorId: string;
  readonly eventId: string;
  /** Bounded inbound text (the channel input cap is enforced before this call). */
  readonly text: string;
  readonly action: ChannelAction;
  readonly threadId?: string;
  readonly receivedAt: string;
  readonly claims?: Readonly<Record<string, unknown>>;
}

/**
 * Host-verified grant for one observed sender. `identity` must satisfy
 * `assertIdentityActive` (host-verified, unexpired, unrevoked); ownership is always
 * derived with `ownershipFromIdentity`, never read from the event or from a narrowing guess.
 */
export interface ChannelAuthorization {
  readonly identity: AgentIdentity;
  /** Host grant revision, re-read on every event; a changed revision is a new authorization. */
  readonly grantRevision: string;
  /**
   * Opt-in for host-initiated notices (`notify`) to this actor.
   * Missing is treated as `false`; inbound messages never need it.
   */
  readonly notifications?: boolean;
}

/**
 * Host-initiated unicast notice. There is deliberately no fan-out field: the notice goes to
 * exactly one already-bound conversation/thread pair owned by `identity` (a group thread with
 * several bound actors, or any unbound pair, is denied). `notifyId` is the idempotency key.
 */
export interface ChannelNotifyInput {
  readonly identity: AgentIdentity;
  readonly connectionId: string;
  readonly externalConversationId: string;
  readonly threadId?: string;
  readonly notifyId: string;
  readonly text: string;
}

export interface ChannelBindingInput {
  readonly connectionId: string;
  readonly externalConversationId: string;
  /** The sender, or `SHARED_THREAD_ACTOR` for a shared thread. */
  readonly externalActorId: string;
  readonly threadId?: string;
  readonly identity: AgentIdentity;
  readonly ownership: OwnershipScope;
  readonly agentAlias?: string;
  /** Incremented by `/new`; part of the default session derivation. */
  readonly generation: number;
}

/** Owned Prism session (and optional branch leaf) for one binding. */
export interface ChannelBinding {
  readonly sessionId: string;
  readonly leafId?: string;
}

/** Opaque adapter presentation payload; values are server-issued controls, never model output. */
export interface ChannelReplyControl {
  readonly label: string;
  readonly value: string;
}

/** One file of a final reply: bytes from the final assistant message, never a URL. They are not journaled. */
export interface ChannelReplyFile {
  readonly kind: "image" | "document";
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly fileName: string;
}

/** Outbound message addressed to the bound destination, or an approval card to the approvers' destination. */
export interface ChannelReply {
  readonly connectionId: string;
  readonly externalConversationId: string;
  /** May be empty only when the reply has `files`. */
  readonly text: string;
  readonly kind: "final" | "notice";
  readonly controls?: readonly ChannelReplyControl[];
  /**
   * An approval card: one message, never split. Its only markup is code blocks between lines of three backticks;
   * the rest is plain text.
   */
  readonly card?: boolean;
  /** Files sent after the text (`ChannelRuntimeOptions.sendFiles`). */
  readonly files?: readonly ChannelReplyFile[];
  /** Destination thread (Telegram `message_thread_id`); replies go to the topic the event came from. */
  readonly threadId?: string;
  /** Transport event/message id being answered, when known. */
  readonly inReplyTo?: string;
}

export interface ChannelSendResult {
  readonly delivered: boolean;
  readonly messageId?: string;
  /**
   * Bounded reason when `delivered` is false (transport error class, not payload), or `files_failed:<n>` when
   * the reply landed but `n` of its files did not.
   */
  readonly reason?: string;
  /** Messages sent again as plain text because the platform refused their formatting. */
  readonly renderFallbacks?: number;
}

/** Channel-imposed caps; store/platform ceilings stay below the hard caps recorded in Task 1. */
export interface ChannelLimits {
  readonly maxInputBytes?: number;
  readonly maxResponseBytes?: number;
  readonly maxPendingPerBinding?: number;
  readonly maxPendingPerProcess?: number;
  readonly maxActiveSessions?: number;
  readonly maxRoutes?: number;
  readonly maxSeenEventsPerConnection?: number;
  readonly stopDeadlineMs?: number;
  /** Journal/reply retention in days; `prune` and `sweep` delete older settled records. */
  readonly retentionDays?: number;
  /** Checkpoint list page size for `prune` and `listUnresolved`. */
  readonly maxJournalPage?: number;
  /**
   * Run `sweep()` every this many ms (default off). Each run deletes settled journal records past
   * `retentionDays` across every ownership scope, in pages of 500; leave it off to keep records for audit.
   */
  readonly retentionSweepMs?: number;
  /** Per-record bound on a journal value, enforced before save. */
  readonly maxJournalRecordBytes?: number;
  /** Lease TTL used when a `LeaseStore` is configured. */
  readonly leaseTtlMs?: number;
  /** Short-lived approval-control validity. */
  readonly approvalTtlMs?: number;
  /** Per-attachment byte ceiling for one `getFile` download (default 1 MiB, hard 4 MiB). */
  readonly maxAttachmentBytes?: number;
  /**
   * Longest platform-requested rate-limit wait (`retry_after`) a send honors (default 60,000 ms). A longer
   * request settles the reply `delivery_failed` without waiting.
   */
  readonly maxRetryAfterMs?: number;
  /**
   * Shortest gap between two `onAssistantDelta` previews of one turn (default 250 ms; 0 previews every
   * delta). Deltas in between are buffered; the cumulative text is redacted once per preview.
   */
  readonly previewIntervalMs?: number;
  /** Largest file a reply sends when `sendFiles` is on (default 10 MiB). */
  readonly maxOutboundFileBytes?: number;
  /** Most files one reply sends when `sendFiles` is on (default 4). */
  readonly maxOutboundFiles?: number;
}

export interface ResolvedChannelLimits {
  readonly maxInputBytes: number;
  readonly maxResponseBytes: number;
  readonly maxPendingPerBinding: number;
  readonly maxPendingPerProcess: number;
  readonly maxActiveSessions: number;
  readonly maxRoutes: number;
  readonly maxSeenEventsPerConnection: number;
  readonly stopDeadlineMs: number;
  readonly retentionDays: number;
  readonly maxJournalPage: number;
  readonly maxJournalRecordBytes: number;
  readonly leaseTtlMs: number;
  readonly approvalTtlMs: number;
  readonly maxAttachmentBytes: number;
  readonly maxRetryAfterMs: number;
  readonly previewIntervalMs: number;
  readonly maxOutboundFileBytes: number;
  readonly maxOutboundFiles: number;
  /** Absent: no timer; the host calls `sweep()` itself. */
  readonly retentionSweepMs?: number;
}

/** Durable lifecycle of one admitted transport event. */
export type ChannelOperationState =
  | "accepted"
  | "executing"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "suspended"
  /** Dead-letter: never claimed, or explicitly reconciled without replay. */
  | "abandoned"
  /** Claimed work whose outcome cannot be proven after a crash; never replayed automatically. */
  | "execution_unknown";

/** Durable delivery state of one staged reply. */
export type ChannelReplyState = "pending" | "delivered" | "delivery_failed" | "delivery_unknown";

/** Journal record for one admitted event; never carries inbound message text. */
export interface ChannelOperationRecord {
  readonly operationId: string;
  readonly eventId: string;
  readonly kind: ChannelAction;
  readonly connectionId: string;
  readonly externalConversationId: string;
  readonly externalActorId: string;
  readonly threadId?: string;
  readonly agentAlias?: string;
  readonly sessionId?: string;
  /** Core run correlation evidence (`RunResult.runId`), durable for reconciliation. */
  readonly runId?: string;
  readonly state: ChannelOperationState;
  readonly replyStaged: boolean;
  readonly attempts: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Bounded error code/class only; message text is never persisted. */
  readonly errorCode?: string;
}

/** Staged outbound reply; the only journal record that holds payload text, bounded and pruned. */
export interface ChannelReplyRecord {
  readonly operationId: string;
  readonly connectionId: string;
  readonly externalConversationId: string;
  readonly threadId?: string;
  readonly kind: "final" | "notice";
  readonly text: string;
  readonly controls?: readonly ChannelReplyControl[];
  readonly card?: boolean;
  /** How many files the reply carried; their bytes are not journaled, so a resend goes without them. */
  readonly fileCount?: number;
  readonly state: ChannelReplyState;
  readonly attempts: number;
  readonly messageId?: string;
  readonly reason?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/**
 * One operation that still needs host attention (no payload): an unresolved lifecycle state, or
 * a settled operation whose reply was never confirmed (`pending`/`delivery_unknown`/`delivery_failed`).
 */
export interface ChannelUnresolvedOperation {
  readonly operationId: string;
  readonly connectionId: string;
  readonly state: ChannelOperationState;
  readonly replyState?: ChannelReplyState;
  readonly version: number;
  readonly updatedAt: string;
}

export interface ChannelReconcileInput {
  /** Verified caller identity; ownership is derived from it and must match the record exactly. */
  readonly identity: AgentIdentity;
  readonly connectionId: string;
  readonly operationId: string;
  /** Optimistic version read from `listUnresolved`; stale values are rejected. */
  readonly expectedVersion: number;
  /** Required when an effect may already have happened (unknown execution or ambiguous send). */
  readonly acknowledgeDuplicateRisk?: boolean;
}

export type ChannelReconcileOutcome =
  | "abandoned"
  | "execution_unknown"
  | "reply_delivered"
  | "reply_failed"
  /** The resend itself was ambiguous: the reply may or may not have landed. */
  | "reply_unknown"
  | "none";

export interface ChannelReconcileResult {
  readonly status: "resolved" | "not_found" | "conflict" | "denied" | "unavailable";
  readonly outcome?: ChannelReconcileOutcome;
  readonly state?: ChannelOperationState;
  /** Bounded explanation, never a raw error payload. */
  readonly detail?: string;
}

export interface ChannelPruneResult {
  readonly scanned: number;
  readonly deleted: number;
  readonly retained: number;
  /** Pass to the next `prune` call to continue; absent when every namespace was read to the end. */
  readonly nextCursor?: string;
}

/** One page of `listUnresolved`. */
export interface ChannelUnresolvedPage {
  readonly items: readonly ChannelUnresolvedOperation[];
  /** Pass to the next `listUnresolved` call to read older records; absent at the end. */
  readonly nextCursor?: string;
}

export interface ChannelSweepInput {
  /** Delete settled records last updated before this ISO time (default: now minus `retentionDays`). */
  readonly before?: string;
  /** Records read per store page (default 500). */
  readonly limit?: number;
  /** Stops the sweep between pages; the result then has `complete: false`. */
  readonly signal?: AbortSignal;
}

export interface ChannelSweepResult extends ChannelPruneResult {
  /** Store pages read. */
  readonly pages: number;
  /** `false` when the sweep was aborted or a page could not be read; run it again. */
  readonly complete: boolean;
}

/** Bounded runtime counters; no message text, external ids, tokens or key material. */
export interface ChannelDiagnostics {
  readonly admitted: number;
  readonly denied: number;
  readonly unsupported: number;
  readonly duplicates: number;
  readonly queued: number;
  readonly active: number;
  readonly completed: number;
  readonly failed: number;
  readonly cancelled: number;
  readonly suspended: number;
  readonly deliveries: number;
  readonly deliveryFailures: number;
  /** Messages sent again as plain text because the platform refused their formatting. */
  readonly renderFallbacks: number;
  readonly truncated: number;
  /** Journal writes/reads that failed; admission fails closed and is counted here. */
  readonly storageFailures: number;
  /** Lease acquisition/renewal failures, including deferrals to another receiver. */
  readonly leaseLosses: number;
}

/**
 * Per-admission options from an adapter. `prepare` resolves attachment text (download, transcribe,
 * extract) and runs at most once, only after the event is authorized, deduplicated and routed to a
 * conversation that can take a turn. A denied, duplicate, command or approval event never calls it.
 * The runtime keeps only the returned event's `text`; transport ids stay those of the admitted event.
 */
export interface ChannelAdmitOptions {
  readonly prepare?: (event: ChannelInboundEvent) => Promise<ChannelInboundEvent | undefined>;
  /** The adapter already knows the event cannot be served: it is denied for this reason, counted and audited. */
  readonly refuse?: ChannelDenialReason;
}

/**
 * Adapter intake callback. Returning the optional `ChannelAdmission` lets an adapter retain its
 * transport acknowledgement on capacity/storage failure; legacy callbacks may return nothing.
 * An adapter with inbound media passes `options.prepare`; a receiver that admits the event must
 * call it after authorization (the channel runtime's `admit` does).
 */
export type ChannelReceive = (event: ChannelInboundEvent, options?: ChannelAdmitOptions) => unknown;

/**
 * Cumulative assistant text observed so far in the current answer of one running turn. This is a
 * *preview* seam: it is never journaled, never counted as a reply, and never replaces the
 * terminal `ChannelReply` — an adapter may render it (Telegram drafts) or ignore it.
 */
export interface ChannelAssistantDelta {
  readonly connectionId: string;
  readonly externalConversationId: string;
  /** Present when the bound conversation is a thread (e.g. a forum topic). */
  readonly threadId?: string;
  /** Redacted cumulative text of the assistant message being produced; may be truncated by the adapter. */
  readonly text: string;
}

/** Transport implementation contract. Adapters await `admit` before acknowledging receipt. */
export interface ChannelAdapter {
  readonly connectionId: string;
  readonly capabilities: ChannelCapabilities;
  start(receive: ChannelReceive): Promise<void>;
  send(reply: ChannelReply): Promise<ChannelSendResult>;
  stop(): Promise<void>;
}

export interface ChannelDrainResult {
  readonly settled: boolean;
  readonly pending: number;
  readonly completed: number;
  readonly failed: number;
  readonly cancelled: number;
}

/** The suspended run an approval is about, and where it was asked for. */
export interface ChannelApprovalRequest {
  /** Every decision the run waits on. One card and one click decide all of them. */
  readonly pending: readonly PendingDecision[];
  /** Who sent the message whose run waits. */
  readonly requester: AgentIdentity;
  readonly route: {
    readonly connectionId: string;
    readonly externalConversationId: string;
    readonly externalActorId: string;
    readonly threadId?: string;
    readonly sessionId: string;
    readonly runId: string;
  };
}

/** Who may decide, and where the card goes. */
export interface ChannelApproverTarget {
  /**
   * Matched against the identity `authorize` returns for the click: same tenant, principal kind and principal id
   * (and account, when named here). An empty list means nobody can decide in chat.
   */
  readonly identities: readonly AgentIdentity[];
  /** `"thread"`: the conversation that asked. Otherwise another conversation of the same connection. */
  readonly destination: "thread" | { readonly externalConversationId: string; readonly threadId?: string };
}

export interface ChannelRuntimeOptions {
  /** Maps an observed sender + action to a verified grant, or `false` when unknown/denied. */
  readonly authorize?: (
    input: ChannelAuthorizeInput,
  ) => ChannelAuthorization | false | undefined | Promise<ChannelAuthorization | false | undefined>;
  /** Host delivery seam, normally the adapter's `send`. */
  readonly deliver: (reply: ChannelReply) => ChannelSendResult | Promise<ChannelSendResult>;
  /** Host-owned binding resolver; defaults to a deterministic per-binding session id. */
  readonly resolveBinding?: (input: ChannelBindingInput) => ChannelBinding | Promise<ChannelBinding>;
  readonly limits?: ChannelLimits;
  readonly redactor?: SecretRedactor;
  /** Durable journal: bindings, operation dedup/CAS claim, intake cursor and reply staging. */
  readonly checkpoints?: CheckpointStore;
  /** Optional fencing: one worker per binding; a lost lease fails closed. */
  readonly leases?: LeaseStore;
  /**
   * Opt-in live preview of the answer being produced by the current turn (cumulative, already
   * redacted, same text the terminal reply will carry). Called only while a turn is running, at most
   * once per `limits.previewIntervalMs` plus once when the run's stream ends, and never journaled.
   */
  readonly onAssistantDelta?: (delta: ChannelAssistantDelta) => void;
  /**
   * Host media seam, normally an adapter's own `fetchAttachment`. Called only with refs of the event
   * being run, only for models that declare image input.
   */
  readonly fetchAttachment?: (ref: ChannelAttachmentRef) => Promise<ChannelAttachmentBytes | undefined | null>;
  /**
   * Send the final message's `image` and `document` blocks as files (default false). Only blocks that carry
   * bytes are sent, within `limits.maxOutboundFileBytes` and `limits.maxOutboundFiles`; the reply text says how
   * many were left out.
   */
  readonly sendFiles?: boolean;
  /**
   * `"shared"` gives each thread one session, one turn at a time, for all its authorized senders (default
   * `"per_actor"`). Events without a `threadId` stay per sender.
   */
  readonly threadSessions?: ChannelThreadSessions;
  /**
   * Required with `threadSessions: "shared"` (`ERR_PRISM_CHANNEL_SHARED_OWNERSHIP`): the scope that owns the
   * thread's session, journal records and memory. Return the same scope for every sender of a thread, without one
   * sender's `userId`. A sender it does not cover (another tenant, say) is refused.
   */
  readonly sharedOwnership?: (input: ChannelSharedOwnershipInput) => OwnershipScope | Promise<OwnershipScope>;
  /**
   * The name the model reads before each message of a shared thread, `[label] text` (default: the principal id;
   * one line, at most 128 characters). Derive it from the identity, never from a platform display name.
   */
  readonly speakerLabel?: (identity: AgentIdentity) => string;
  /**
   * Receives one record per `admit` and `notify` outcome: who, where, and why it was refused, never the text.
   * Needs `auditKey` or `auditRawIds: true` (`ERR_PRISM_CHANNEL_AUDIT_KEY_REQUIRED`). It runs beside the
   * admission and cannot change it: a throw or rejection goes to the host logger. `drain` and `stop` wait for it.
   */
  readonly onAdmission?: (record: ChannelAdmissionRecord) => void | Promise<void>;
  /** The key that hashes platform ids in admission records; read once, at the first record. */
  readonly auditKey?: ChannelSecretSource;
  /** Put the platform's own event, conversation, thread and sender ids in admission records (default false). */
  readonly auditRawIds?: boolean;
  /**
   * Names who decides approvals instead of the requester, who then decides only when listed. Called once per card.
   * The approver's click still has to pass `authorize` (action `approval`); the run goes on as the requester, who is
   * authorized again first. A throw, or no active identity, leaves the request without controls.
   */
  readonly approvers?: (input: ChannelApprovalRequest) => ChannelApproverTarget | Promise<ChannelApproverTarget>;
  /** Link to the host's own approval page, for a card that cannot show its arguments and so has no Allow control. */
  readonly decisionUrl?: (input: ChannelApprovalRequest) => string | undefined | Promise<string | undefined>;
  /** The adapter's `capabilities`; the runtime reads the card limit from them. The `connect*` functions pass it. */
  readonly capabilities?: ChannelCapabilities;
  /** Shared host lifecycle: while draining new admissions are denied and in-flight turns are tracked. */
  readonly lifecycle?: HostLifecycle;
}

export interface ChannelRuntime {
  /**
   * Authorize and admit one event; resolves before the adapter acknowledges transport receipt.
   * `options.prepare` (attachment text) runs only for an authorized, routed, non-duplicate turn.
   */
  admit(event: ChannelInboundEvent, options?: ChannelAdmitOptions): Promise<ChannelAdmission>;
  /** Host-initiated unicast notice to an existing binding. */
  notify(input: ChannelNotifyInput): Promise<ChannelAdmission>;
  /** Wait for queued/running work to settle, up to `deadlineMs` (unbounded when omitted). */
  drain(options?: { readonly deadlineMs?: number }): Promise<ChannelDrainResult>;
  diagnostics(): ChannelDiagnostics;
  /** Reject new admissions, cancel queued work, abort active runs, wait bounded for settle. */
  stop(): Promise<void>;
  /** Authorized resolution of one dead-letter/unknown operation or undelivered staged reply. */
  reconcile(input: ChannelReconcileInput): Promise<ChannelReconcileResult>;
  /**
   * One page (newest first) of operations in one ownership scope that need attention: unresolved
   * (`accepted`/`executing`) work, or a reply that was never confirmed. Page on with `nextCursor`.
   */
  listUnresolved(input: {
    readonly identity: AgentIdentity;
    readonly limit?: number;
    readonly cursor?: string;
  }): Promise<ChannelUnresolvedPage>;
  /**
   * Delete settled journal records past retention in one ownership scope; unresolved work is never
   * pruned. One call reads one page per journal namespace; continue with `nextCursor`.
   */
  prune(input: { readonly identity: AgentIdentity; readonly now?: string; readonly cursor?: string }): Promise<ChannelPruneResult>;
  /**
   * Host operation (never reachable from chat): delete settled journal records past retention across
   * every ownership scope, page by page, until the journal is read to the end. Same retention rule as
   * `prune`. Runs only when the host calls it, or every `limits.retentionSweepMs` when set.
   */
  sweep(input?: ChannelSweepInput): Promise<ChannelSweepResult>;
}

/** The runtime operations a connect handle exposes (`ChannelConnectionHandle.runtime`). */
export type ChannelConnectionRuntime = Pick<ChannelRuntime, "prune" | "listUnresolved" | "reconcile" | "notify" | "diagnostics" | "sweep">;

/**
 * Receiver state of one connection. `starting` while `start()` runs; `running` once it receives;
 * `degraded` while it recovers from a transient failure (lost socket, failed lease renewal);
 * `stopped` before `start()`, after `close()`, and after a failure it cannot recover from.
 */
export type ChannelConnectionState = "starting" | "running" | "degraded" | "stopped";

/** Stable codes of `ChannelConnectionHealth.lastError`. */
export type ChannelConnectionErrorCode =
  /** The platform refused the credential (Telegram 401/403); a new token is needed. */
  | "ERR_PRISM_CHANNEL_AUTH"
  /** The receiver lease could not be renewed or was lost. */
  | "ERR_PRISM_CHANNEL_LEASE"
  /** The socket, gateway or daemon connection dropped or refused the connection. */
  | "ERR_PRISM_CHANNEL_DISCONNECTED"
  /** The receiver failed for another reason (including a failed `start()`). */
  | "ERR_PRISM_CHANNEL_RECEIVER_FAILED";

export interface ChannelConnectionHealth {
  readonly state: ChannelConnectionState;
  /** ISO time of the last state change. */
  readonly since: string;
  /** The failure behind the current `degraded`/`stopped` state; the message is redacted by the channel redactor. */
  readonly lastError?: { readonly code: ChannelConnectionErrorCode; readonly message: string };
}

/**
 * How an adapter reports a receiver state change (`onReceiverState` adapter option). The connect
 * functions turn these reports into `ChannelConnectionHandle.health()` and `onStateChange`.
 */
export type ChannelReceiverReport = (
  state: ChannelConnectionState,
  error?: { readonly code: ChannelConnectionErrorCode; readonly message: string },
) => void;

export interface ChannelConnectionHandle {
  /**
   * The signed HTTP entry: the Slack Events API (`signingSecret`), Discord Interactions (`publicKey`), the
   * Telegram webhook (`webhookSecret`) and the Teams messaging endpoint. The signature, token or secret is checked
   * before the body is parsed; without one configured every request answers `401`. Signal has no HTTP entry and answers `404`; email has none and throws. Mount this, never
   * `handleVerified`, for requests from the network.
   */
  handleRequest(request: Request): Promise<Response>;
  /**
   * Admits input the host has already verified: a pre-parsed `ChannelInboundEvent`, or a raw platform payload
   * (a Slack event or `block_actions` body, a Discord Gateway dispatch `{ t, d }`, a Teams activity, a Telegram update, a
   * signal-cli notification, a mail as `{ raw, authenticated }`). No signature check runs here, so the caller asserts the input's origin: never
   * pass webhook JSON that did not pass the platform's verification. A `Request` throws `TypeError`.
   */
  handleVerified(update: unknown): Promise<unknown>;
  start(): Promise<void>;
  close(): Promise<void>;
  stop(): Promise<void>;
  drain(options?: { readonly deadlineMs?: number }): Promise<ChannelDrainResult>;
  /** The receiver's current state; `onStateChange` (a connect option) sees every change. */
  health(): ChannelConnectionHealth;
  /** The connection's runtime: recovery (`listUnresolved`, `reconcile`), notices, diagnostics and journal retention. */
  readonly runtime: ChannelConnectionRuntime;
}

export { CHANNEL_TOKEN_LITERAL_CODE, ChannelTokenLiteralError } from "./secret-ref.js";
