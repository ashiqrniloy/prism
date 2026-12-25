import { JsonObject, OwnershipScope, ToolDefinition, ToolExecutionContext } from "@arnilo/prism";
import { ArtifactBodyRef, ArtifactBodyStore } from "@arnilo/prism/artifacts";
import type { WorkSandboxFilesystem } from "../tools/filesystem.js";
import { AgentIdentity } from "./identity.js";
import type { WorkOutboundInspector } from "./outbound.js";
export type WorkProvider = "microsoft365" | "google-workspace";

export type Microsoft365Capability = "mail" | "calendar" | "files" | "tasks" | "todo" | "planner" | "teams";

export type Microsoft365Op =
  | "version"
  | "mail.list"
  | "mail.get"
  | "mail.search"
  | "mail.attachment.get"
  | "mail.send"
  | "mail.reply"
  | "calendar.list"
  | "calendar.add"
  | "calendar.update"
  | "calendar.delete"
  | "file.list"
  | "file.search"
  | "file.get"
  | "file.add"
  | "file.copy"
  | "file.share"
  | "todo.list"
  | "todo.add"
  | "todo.complete"
  | "planner.list"
  | "planner.add"
  | "planner.complete";

export type GoogleWorkspaceCapability = "mail" | "calendar" | "files" | "tasks" | "docs" | "sheets" | "slides";

export type GoogleWorkspaceOp =
  | "version"
  | "mail.list"
  | "mail.get"
  | "mail.search"
  | "mail.attachment.get"
  | "mail.send"
  | "mail.reply"
  | "calendar.list"
  | "calendar.add"
  | "calendar.update"
  | "calendar.delete"
  | "file.list"
  | "file.get"
  | "file.add"
  | "file.share"
  | "task.list"
  | "task.add"
  | "task.complete"
  | "docs.create"
  | "docs.update"
  | "sheets.create"
  | "sheets.update"
  | "slides.create"
  | "slides.update";

export interface WorkLimits {
  readonly maxPaginationPages?: number;
  readonly maxItemsPerPage?: number;
  readonly maxAggregateItems?: number;
  readonly maxRequestBytes?: number;
  readonly maxResponseBytes?: number;
  readonly maxFileBytes?: number;
  /** Bytes of one mail attachment `*_mail_attachment_get` downloads; the smaller of this and `maxFileBytes` applies. */
  readonly maxAttachmentBytes?: number;
  readonly maxStdoutBytes?: number;
  readonly maxStderrBytes?: number;
  readonly timeoutMs?: number;
  /** CLI processes one runner runs at once; a call past it waits in the runner's FIFO queue. */
  readonly maxConcurrency?: number;
  /** CLI calls that may wait for a process slot; one more is `ERR_PRISM_WORK_BUSY` (retryable). */
  readonly maxQueuedCalls?: number;
  /**
   * HTTP adapters: retries of a read (`GET`) on `429`/`503`, waiting `Retry-After` (capped at
   * `timeoutMs`) or 500 ms × 2^attempt with jitter. A write is never retried by the connector.
   * The write tools also pass `maxRetries + 1` as the idempotency claim's attempt count.
   */
  readonly maxRetries?: number;
  /** UTF-8 bytes of an idempotency claim key or the kernel's call key; a longer one is `ERR_PRISM_WORK_LIMIT`. */
  readonly maxIdempotencyKeyBytes?: number;
  readonly maxJsonDepth?: number;
  readonly maxJsonProperties?: number;
  /** UTF-8 bytes of mail body text `*_mail_get` returns; longer bodies are cut with `bodyTruncated: true`. */
  readonly maxMailBodyBytes?: number;
}
export type ResolvedWorkLimits = Required<WorkLimits>;

export interface WorkCitation {
  readonly citationId: string;
  readonly provider: WorkProvider;
  readonly resourceId?: string;
  readonly url?: string;
}

/** A file attached to a mail. */
export interface WorkMailAttachment {
  /** What `*_mail_attachment_get` takes as `attachmentId`. */
  readonly id: string;
  readonly name?: string;
  /** The type the sender declared. */
  readonly mimeType?: string;
  readonly size?: number;
}

export interface WorkMailMessage extends WorkCitation {
  readonly subject?: string;
  readonly preview?: string;
  readonly from?: string;
  readonly to?: readonly string[];
  readonly cc?: readonly string[];
  /** Where a reply goes, when the sender asked for another address than `from`. */
  readonly replyTo?: readonly string[];
  readonly threadId?: string;
  /** The message's own `Message-ID` header. */
  readonly messageIdHeader?: string;
  readonly receivedAt?: string;
  /** Plain-text body (HTML converted to text), cut at `maxMailBodyBytes`. Only `*_mail_get` returns it. */
  readonly body?: string;
  readonly bodyTruncated?: boolean;
  readonly hasAttachments?: boolean;
  /** Only `*_mail_get` returns it; the m365 CLI adapter cannot. */
  readonly attachments?: readonly WorkMailAttachment[];
  /** The provider listed more attachments than are shown. */
  readonly attachmentsTruncated?: boolean;
  readonly isDraft?: boolean;
  readonly changeKey?: string;
  readonly untrusted: true;
}

/** A guest of a calendar event. */
export interface WorkEventAttendee {
  readonly email: string;
  readonly name?: string;
  readonly optional?: boolean;
  /** A meeting room or equipment, not a person. */
  readonly resource?: boolean;
  /** The guest's answer, in the provider's words. */
  readonly response?: string;
}

export interface WorkCalendarEvent extends WorkCitation {
  readonly subject?: string;
  /** With its UTC offset, or `Z`; without one it is in `timeZone`. An all-day Google event has only a date. */
  readonly start?: string;
  readonly end?: string;
  /** The provider's name of the zone `start` and `end` are in, when they carry no offset. */
  readonly timeZone?: string;
  readonly organizer?: string;
  readonly attendees?: readonly WorkEventAttendee[];
  readonly changeKey?: string;
  readonly untrusted: true;
}

export interface WorkFileItem extends WorkCitation {
  readonly name?: string;
  readonly size?: number;
  readonly eTag?: string;
  /** The drive the file is in; `m365_file_get` needs it for a file outside the user's own drive. */
  readonly driveId?: string;
  readonly mimeType?: string;
  readonly untrusted: true;
}

export interface WorkTaskItem extends WorkCitation {
  readonly title?: string;
  readonly status?: string;
  readonly changeKey?: string;
  readonly untrusted: true;
}

export interface WorkPage<T> {
  readonly items: readonly T[];
  readonly nextCursor?: string;
  readonly truncated?: boolean;
  readonly untrusted: true;
}

export interface WorkDraftApproval {
  readonly draftId: string;
  readonly revision: number;
  readonly payloadDigest: string;
  readonly policyRevision?: string;
  readonly identityKey?: string;
  readonly approver?: string;
  /** Who approved: `"kernel"` for an allowed `tool.call` ask, `"service"` for the host's approval service. */
  readonly via?: "kernel" | "service";
  /** The call the kernel's ask approved. */
  readonly toolCallId?: string;
  readonly approvedAt?: string;
  readonly expiresAt?: string;
}

export interface WorkDraft {
  readonly draftId: string;
  readonly provider: WorkProvider;
  readonly op: string;
  readonly identityKey: string;
  readonly payload: JsonObject;
  readonly revision: number;
  readonly payloadDigest: string;
  readonly recipients?: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly status: "pending" | "pending_approval" | "approved" | "executing" | "executed" | "rejected" | "unknown";
  readonly approval?: WorkDraftApproval;
  readonly concurrencyToken?: string;
  readonly executedAt?: string;
  readonly bodyRef?: ArtifactBodyRef;
  readonly policyRevision?: string;
  readonly mode?: "ephemeral" | "durable";
}

export interface WorkDraftCreateInput {
  readonly draftId?: string;
  readonly provider: WorkProvider;
  readonly op: string;
  readonly identity: AgentIdentity;
  readonly payload: JsonObject;
  readonly policyRevision?: string;
  readonly signal?: AbortSignal;
  readonly caller?: ToolExecutionContext;
}

export interface WorkDraftRefInput {
  readonly draftId: string;
  readonly identity: AgentIdentity;
  readonly provider?: WorkProvider;
  readonly signal?: AbortSignal;
  readonly caller?: ToolExecutionContext;
}

export interface WorkDraftUpdateInput {
  readonly draftId: string;
  readonly identity: AgentIdentity;
  readonly payload: JsonObject;
  readonly expectedRevision?: number;
  readonly expectedConcurrencyToken?: string;
  readonly policyRevision?: string;
  readonly signal?: AbortSignal;
  readonly caller?: ToolExecutionContext;
}

export interface WorkDraftApproveInput {
  readonly draftId: string;
  readonly identity: AgentIdentity;
  readonly approval: WorkDraftApproval;
  readonly expectedConcurrencyToken?: string;
  readonly signal?: AbortSignal;
  readonly caller?: ToolExecutionContext;
}

export interface WorkDraftMarkInput {
  readonly draftId: string;
  readonly identity: AgentIdentity;
  readonly status: WorkDraft["status"];
  readonly concurrencyToken?: string;
  readonly expectedConcurrencyToken?: string;
  readonly signal?: AbortSignal;
  readonly caller?: ToolExecutionContext;
}

export interface WorkDraftStore {
  readonly mode: "ephemeral" | "durable";
  createDraft(input: WorkDraftCreateInput): Promise<WorkDraft> | WorkDraft;
  getDraft(input: WorkDraftRefInput): Promise<WorkDraft | undefined> | WorkDraft | undefined;
  updateDraft(input: WorkDraftUpdateInput): Promise<WorkDraft> | WorkDraft;
  approveDraft(input: WorkDraftApproveInput): Promise<WorkDraft> | WorkDraft;
  markDraft(input: WorkDraftMarkInput): Promise<WorkDraft> | WorkDraft;
}

export interface SyncWorkDraftStore extends WorkDraftStore {
  createDraft(input: WorkDraftCreateInput): WorkDraft;
  getDraft(input: WorkDraftRefInput): WorkDraft | undefined;
  updateDraft(input: WorkDraftUpdateInput): WorkDraft;
  approveDraft(input: WorkDraftApproveInput): WorkDraft;
  markDraft(input: WorkDraftMarkInput): WorkDraft;
}

/** Bounded summary retained after an approved external mutation. */
export interface WorkMutationResult {
  readonly draftId: string;
  readonly resourceId?: string;
}

export interface WorkMutationFailure {
  readonly code: string;
  readonly reference?: string;
}

export type WorkMutationStatus = "in_progress" | "completed" | "failed_retryable" | "failed_terminal" | "unknown";

export interface WorkMutationKey {
  /** Active host-verified identity; its exact owner/principal scopes this mutation. */
  readonly identity: AgentIdentity;
  readonly key: string;
  readonly op: string;
  readonly signal?: AbortSignal;
  readonly caller?: ToolExecutionContext;
}

export interface WorkMutationBeginInput extends WorkMutationKey {
  /** The kernel's per-call idempotency key of the call that claims, recorded for audit. */
  readonly callKey?: string;
  readonly claimTtlMs?: number;
  readonly maxAttempts?: number;
}

export interface WorkMutationTransitionInput extends WorkMutationKey {
  readonly claimToken: string;
  readonly expectedVersion: number;
}

export interface WorkMutationRecord extends OwnershipScope {
  readonly principalId: string;
  readonly key: string;
  readonly op: string;
  readonly status: WorkMutationStatus;
  readonly attempt: number;
  readonly version: number;
  readonly claimToken?: string;
  /** The kernel's per-call idempotency key of the call that holds or held the claim. */
  readonly callKey?: string;
  readonly result?: WorkMutationResult;
  readonly failure?: WorkMutationFailure;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly expiresAt?: string;
}

export interface IdempotencyStore {
  /**
   * Reconciliation read. Normal execution starts with {@link begin}.
   *
   * Adapters reject with the portable codes `ERR_PRISM_WORK_IDEMPOTENCY` (rejected
   * claim/transition) and `ERR_PRISM_WORK_IDEMPOTENCY_CONFLICT` (lost race or stale
   * claim token). The error class is adapter-specific — a memory store throws
   * `WorkToolError`, the PostgreSQL adapter throws `EnterprisePostgresError` — so
   * hosts match on {@link WorkToolError.code}, never on `instanceof`.
   */
  get(input: WorkMutationKey): Promise<WorkMutationRecord | undefined>;
  begin(input: WorkMutationBeginInput): Promise<{ readonly outcome: "acquired" | "existing"; readonly record: WorkMutationRecord }>;
  complete(input: WorkMutationTransitionInput & { readonly result: WorkMutationResult }): Promise<WorkMutationRecord>;
  fail(
    input: WorkMutationTransitionInput & { readonly status: "failed_retryable" | "failed_terminal"; readonly failure: WorkMutationFailure },
  ): Promise<WorkMutationRecord>;
  markUnknown(input: WorkMutationTransitionInput & { readonly failure?: WorkMutationFailure }): Promise<WorkMutationRecord>;
  resolveUnknown(
    input: WorkMutationKey & {
      readonly expectedVersion: number;
      readonly status: "failed_retryable" | "failed_terminal";
      readonly failure?: WorkMutationFailure;
    },
  ): Promise<WorkMutationRecord>;
}

export interface WorkApprovalCheckInput {
  readonly draftId: string;
  readonly op: string;
  readonly identity: AgentIdentity;
  readonly revision?: number;
  readonly payloadDigest?: string;
  readonly recipients?: readonly string[];
  readonly policyRevision?: string;
}

export interface WorkApprovalGate {
  /** Return true or an approval decision when host already authorized this draft/mutation. */
  isApproved(
    input: WorkApprovalCheckInput | { draftId: string; op: string; identity: AgentIdentity },
  ): Promise<boolean | WorkDraftApproval> | boolean | WorkDraftApproval;
}

export interface ExternalRecipientPolicy {
  /**
   * Return true when an address, or the bare domain of a domain-wide share (`corp.example`), may
   * receive mail or a share. Default deny.
   */
  allow(address: string): boolean;
}

export interface WorkCliExecResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface WorkCliRunner {
  exec(argv: readonly string[], options?: { signal?: AbortSignal; env?: Readonly<Record<string, string>> }): Promise<WorkCliExecResult>;
}

/**
 * Late-bound, per-identity connector token source. Returns env vars to inject (e.g.
 * `{ M365_ACCESSTOKEN: "…" }`) or undefined when the credential is missing/expired/revoked,
 * which fails the call closed. Tokens never appear in argv or model context.
 */
export interface WorkTokenProvider {
  tokenEnv(
    identity: AgentIdentity,
    signal?: AbortSignal,
    caller?: ToolExecutionContext,
  ): Promise<Readonly<Record<string, string>> | undefined> | Readonly<Record<string, string>> | undefined;
}

export interface Microsoft365Adapter {
  readonly provider: "microsoft365";
  readonly identity: AgentIdentity;
  readonly allowedOps: ReadonlySet<Microsoft365Op>;
  readonly draftStore?: WorkDraftStore;
  ensureReady(signal?: AbortSignal, caller?: ToolExecutionContext): Promise<string>;
  runOp(op: Microsoft365Op, args: JsonObject, signal?: AbortSignal, caller?: ToolExecutionContext): Promise<unknown>;
  /** Throw what `runOp` would refuse before it starts anything, so nobody is asked about a write that cannot be sent. */
  checkArgs?(op: Microsoft365Op, args: JsonObject): void;
  /**
   * Read what a reply, an event update or an event delete acts on: the reply's recipients and headers, or
   * the event's guests. The answer goes into the draft payload, so the recipient policy and the approval
   * cover it. Without this method those write tools are not offered. The key `currentGuests` may hold the event's
   * guest entries as the provider has them: it stays out of the draft, and `runOp` gets it with an event update.
   */
  readTarget?(op: Microsoft365Op, args: JsonObject, signal?: AbortSignal, caller?: ToolExecutionContext): Promise<JsonObject>;
  createDraft(
    op: Microsoft365Op,
    payload: JsonObject,
    options?: { draftId?: string; policyRevision?: string },
  ): Promise<WorkDraft> | WorkDraft;
  getDraft(draftId: string): Promise<WorkDraft | undefined> | WorkDraft | undefined;
  updateDraft?(
    draftId: string,
    payload: JsonObject,
    options?: { expectedRevision?: number; concurrencyToken?: string },
  ): Promise<WorkDraft> | WorkDraft;
  approveDraft?(approval: WorkDraftApproval): Promise<WorkDraft> | WorkDraft;
  markDraft(
    draftId: string,
    status: WorkDraft["status"],
    concurrencyToken?: string,
    expectedConcurrencyToken?: string,
  ): Promise<WorkDraft> | WorkDraft;
}

export interface GoogleWorkspaceAdapter {
  readonly provider: "google-workspace";
  readonly identity: AgentIdentity;
  readonly allowedOps: ReadonlySet<GoogleWorkspaceOp>;
  readonly draftStore?: WorkDraftStore;
  ensureReady(signal?: AbortSignal, caller?: ToolExecutionContext): Promise<string>;
  runOp(op: GoogleWorkspaceOp, args: JsonObject, signal?: AbortSignal, caller?: ToolExecutionContext): Promise<unknown>;
  /** Throw what `runOp` would refuse before it starts anything, so nobody is asked about a write that cannot be sent. */
  checkArgs?(op: GoogleWorkspaceOp, args: JsonObject): void;
  /**
   * Read what a reply, an event update or an event delete acts on: the reply's recipients and headers, or
   * the event's guests. The answer goes into the draft payload, so the recipient policy and the approval
   * cover it. Without this method those write tools are not offered. The key `currentGuests` may hold the event's
   * guest entries as the provider has them: it stays out of the draft, and `runOp` gets it with an event update.
   */
  readTarget?(op: GoogleWorkspaceOp, args: JsonObject, signal?: AbortSignal, caller?: ToolExecutionContext): Promise<JsonObject>;
  createDraft(
    op: GoogleWorkspaceOp,
    payload: JsonObject,
    options?: { draftId?: string; policyRevision?: string },
  ): Promise<WorkDraft> | WorkDraft;
  getDraft(draftId: string): Promise<WorkDraft | undefined> | WorkDraft | undefined;
  updateDraft?(
    draftId: string,
    payload: JsonObject,
    options?: { expectedRevision?: number; concurrencyToken?: string },
  ): Promise<WorkDraft> | WorkDraft;
  approveDraft?(approval: WorkDraftApproval): Promise<WorkDraft> | WorkDraft;
  markDraft(
    draftId: string,
    status: WorkDraft["status"],
    concurrencyToken?: string,
    expectedConcurrencyToken?: string,
  ): Promise<WorkDraft> | WorkDraft;
}

export interface WorkFileArtifactStore {
  readonly bodies: ArtifactBodyStore;
  /** Host owns artifact naming and ownership; work tools supply verified download metadata. */
  createRef(input: {
    readonly context: ToolExecutionContext;
    readonly provider: WorkProvider;
    readonly itemId?: string;
    readonly mime: string;
    readonly byteLength: number;
    readonly contentHash: string;
  }): ArtifactBodyRef;
}

/** A downloaded file, before it is stored or written. */
export interface WorkInboundFile {
  readonly bytes: Uint8Array;
  /** A mail attachment's file name, as its sender wrote it; for a drive file the provider's item id. */
  readonly name?: string;
  /** The type a mail attachment's sender declared. */
  readonly mimeType?: string;
}

/** The host's check of a downloaded file, the package service `work.scanInbound`. A throw refuses the file. */
export type WorkInboundScan = (file: WorkInboundFile, signal?: AbortSignal) => Promise<void> | void;

export interface WorkToolsOptions {
  readonly microsoft365?: Microsoft365Adapter;
  /** File-byte limit for tool-side artifact and filesystem transfers; match adapter limits when overridden. */
  readonly limits?: WorkLimits;
  readonly googleWorkspace?: GoogleWorkspaceAdapter;
  readonly approval?: WorkApprovalGate;
  readonly idempotencyStore?: IdempotencyStore;
  readonly externalRecipients?: ExternalRecipientPolicy;
  /** Optional contained filesystem used for downloaded files and sandbox-source uploads. */
  readonly filesystem?: WorkSandboxFilesystem;
  /** Optional host-owned artifact body store for downloaded files and sandbox-source uploads. */
  readonly artifacts?: WorkFileArtifactStore;
  /** Checks a downloaded file before it is stored. Without it `*_file_get` and `*_mail_attachment_get` are not offered. */
  readonly scanInbound?: WorkInboundScan;
  /** Checks what an approved write is about to send. Without it nothing is checked. */
  readonly outbound?: WorkOutboundInspector;
  /** Time one outbound check may take, in milliseconds. Default 10,000; past it nothing is sent. */
  readonly outboundTimeoutMs?: number;
}

export type WorkToolSet = readonly ToolDefinition[];
