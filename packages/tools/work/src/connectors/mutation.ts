import { createHash } from "node:crypto";
import type { JsonObject } from "@arnilo/prism";
import { type MutationTrace, traceContent, traceDraft } from "./audit.js";
import { canonicalJson, computePayloadDigest, extractDraftRecipients, validateApproval } from "./draft-transitions.js";
import { WorkToolError } from "./errors.js";
import { classifiedError, errorCode, failureBeforeSend, failureClass } from "./failures.js";
import { identityKey } from "./idempotency.js";
import { assertIdentityActive } from "./identity.js";
import { resolveWorkLimits } from "./limits.js";
import { inspectOutbound, type OutboundWrite } from "./outbound.js";
import { assertDraftOwner, assertRecipientsAllowed, type WorkAdapter } from "./tool-helpers.js";
import type {
  IdempotencyStore,
  WorkApprovalCheckInput,
  WorkDraft,
  WorkDraftApproval,
  WorkMutationKey,
  WorkMutationRecord,
  WorkMutationResult,
  WorkProvider,
  WorkToolsOptions,
} from "./types.js";
import { splitTarget } from "./write-target.js";

/** One connector write call: what it runs on, and the audit record it fills in. */
export interface MutationRun extends OutboundWrite {
  readonly adapter: WorkAdapter;
  readonly trace: MutationTrace;
  /** Kernel mode: the ask this call was allowed by. Absent in service mode. */
  readonly kernelAsk?: { readonly payloadDigest: string };
  /** The write notifies people the provider lists, so the target is read again just before the send. */
  readonly recheckTarget?: boolean;
}

type DuplicateResult = {
  readonly draftId: string;
  readonly resourceId?: string;
  readonly status: "duplicate";
  readonly untrusted: true;
};

type PendingApproval = {
  readonly draftId: string;
  readonly revision: number;
  readonly payloadDigest: string;
  readonly status: "pending_approval";
  readonly untrusted: true;
};

/** What a write call would send, computed without storing or sending anything. */
export interface RenderedDraft {
  readonly payload: JsonObject;
  readonly payloadDigest: string;
  readonly recipients: readonly string[];
  /** The draft named by the call's `draftId`. */
  readonly draft?: WorkDraft;
}

/** A tool's payload split into the draft it names and the fields that go into the draft. */
function splitDraftRef(payload: JsonObject): { readonly draftId?: string; readonly revision?: number; readonly fields: JsonObject } {
  const { draftId, revision, idempotencyKey: _modelKey, ...fields } = payload;
  return {
    ...(typeof draftId === "string" && draftId.trim() ? { draftId: draftId.trim() } : {}),
    ...(typeof revision === "number" ? { revision } : {}),
    fields,
  };
}

/**
 * Render a write call without side effects: load the draft it names (owner, op and revision checks),
 * merge the arguments over it, run the recipient policy and the adapter's own checks, and compute the
 * digest the run will have.
 */
export async function renderDraft(
  options: WorkToolsOptions,
  adapter: WorkAdapter,
  op: string,
  payload: JsonObject,
  trace: MutationTrace,
): Promise<RenderedDraft> {
  const { draftId, revision, fields } = splitDraftRef(payload);
  const draft = draftId ? await requireDraft(adapter, draftId) : undefined;
  if (draft) assertDraftUsable(adapter, op, draft, revision);
  const merged: JsonObject = draft ? { ...draft.payload, ...fields } : fields;
  const content = checkContent(options, trace, merged, draft);
  adapter.checkArgs?.(op as never, merged);
  return { payload: merged, ...content, ...(draft ? { draft } : {}) };
}

/**
 * Run a write operation through its draft: load or create the draft, obtain approval, then run it
 * once. Order: recipient policy before approval, approval before the claim. A draft that is executing
 * or executed is not run again: the call reads the claim record.
 */
export async function executeApprovedMutation(run: MutationRun, payload: JsonObject): Promise<unknown> {
  const loaded = await loadOrCreateDraft(run, payload);
  traceDraft(run.trace, loaded);
  if (isRunning(loaded)) return replayDraftRun(run, loaded);
  const outcome = await approveOnce(run, loaded);
  if ("status" in outcome) return outcome;
  return outcome.approved ? runClaimed(run, outcome.draft) : pendingApproval(run, outcome.draft);
}

/**
 * `obtainApproval`, retried when a concurrent call approved the draft, or moved it to executing,
 * between the load and the approval (a compare-and-set conflict): the draft is read again; a running
 * draft is replayed as `duplicate`, the same revision is approved once more (at most twice).
 */
async function approveOnce(run: MutationRun, loaded: WorkDraft): Promise<Awaited<ReturnType<typeof obtainApproval>> | DuplicateResult> {
  let draft = loaded;
  for (let attempt = 0; ; attempt++) {
    try {
      return await obtainApproval(run, draft);
    } catch (error) {
      const latest = isDraftConflict(error) && attempt < 2 ? await run.adapter.getDraft(loaded.draftId) : undefined;
      if (latest && isRunning(latest)) return replayDraftRun(run, latest);
      if (latest?.revision !== loaded.revision || latest.payloadDigest !== loaded.payloadDigest) throw error;
      draft = latest;
    }
  }
}

export function isRunning(draft: WorkDraft): boolean {
  return draft.status === "executing" || draft.status === "executed";
}

function isDraftConflict(error: unknown): error is WorkToolError {
  return error instanceof WorkToolError && error.code === "ERR_PRISM_WORK_DRAFT_CONFLICT";
}

/**
 * The idempotency key an approved draft runs under: one claim per draft revision, so two calls, or
 * two sessions, on the same approved draft run it once.
 */
function draftClaimKey(provider: WorkProvider, draftId: string, revision: number): string {
  return `draft:${provider}:${draftId}@${revision}`;
}

/**
 * The id of the draft a call without `draftId` creates, derived from the kernel's per-call key, so a
 * replay of the same call (after a crash or resume) finds its own draft instead of creating and
 * running a second one. Without a kernel key the store picks a random id.
 */
function callDraftId({ adapter, op, context }: MutationRun): string | undefined {
  if (!context.idempotencyKey) return undefined;
  const hash = createHash("sha256")
    .update(`${identityKey(adapter.identity)}\0${op}\0${context.idempotencyKey}`)
    .digest("hex");
  return `call_${hash.slice(0, 32)}`;
}

/** Load the draft named by the payload's `draftId` and merge the arguments over it, or create the call's own draft. */
async function loadOrCreateDraft(run: MutationRun, payload: JsonObject): Promise<WorkDraft> {
  const { draftId, revision, fields } = splitDraftRef(payload);
  if (draftId) return mergeIntoDraft(run, await requireDraft(run.adapter, draftId), revision, fields);
  const callId = callDraftId(run);
  const existing = callId ? await run.adapter.getDraft(callId) : undefined;
  if (existing) return mergeIntoDraft(run, existing, revision, fields);
  checkContent(run.options, run.trace, fields);
  if (!callId) return run.adapter.createDraft(run.op as never, fields);
  try {
    return await run.adapter.createDraft(run.op as never, fields, { draftId: callId });
  } catch (error) {
    // A simultaneous replay of the same call created the draft first: use it.
    const other = isDraftConflict(error) ? await run.adapter.getDraft(callId) : undefined;
    if (!other) throw error;
    return mergeIntoDraft(run, other, revision, fields);
  }
}

async function requireDraft(adapter: WorkAdapter, draftId: string): Promise<WorkDraft> {
  const draft = await adapter.getDraft(draftId);
  if (!draft) throw new WorkToolError("ERR_PRISM_WORK_DRAFT", `Draft ${draftId} not found`);
  return draft;
}

/**
 * The existing draft with the arguments merged over it: identity, op, revision and status checks, the
 * recipient policy on the merged payload, and a new revision when the payload changed.
 */
async function mergeIntoDraft(
  { options, adapter, op, trace }: MutationRun,
  existing: WorkDraft,
  expectedRevision: number | undefined,
  fields: JsonObject,
): Promise<WorkDraft> {
  assertDraftUsable(adapter, op, existing, expectedRevision);
  const merged: JsonObject = { ...existing.payload, ...fields };
  const { payloadDigest } = checkContent(options, trace, merged, existing);
  if (isRunning(existing) || payloadDigest === existing.payloadDigest) return existing;
  return adapter.updateDraft
    ? adapter.updateDraft(existing.draftId, merged, { expectedRevision: existing.revision })
    : adapter.createDraft(op as never, merged);
}

function assertDraftUsable(adapter: WorkAdapter, op: string, existing: WorkDraft, expectedRevision: number | undefined): void {
  assertDraftOwner(adapter, existing);
  if (existing.op !== op || existing.provider !== adapter.provider) {
    throw new WorkToolError("ERR_PRISM_WORK_DRAFT", `Draft ${existing.draftId} is a ${existing.provider} ${existing.op} draft, not ${op}`);
  }
  if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
    throw new WorkToolError(
      "ERR_PRISM_WORK_DRAFT_STALE",
      `Draft revision mismatch (expected ${expectedRevision}, got ${existing.revision})`,
    );
  }
  if (existing.status === "unknown") {
    throw new WorkToolError("ERR_PRISM_WORK_IDEMPOTENCY_UNKNOWN", "Draft outcome is unknown and requires reconciliation");
  }
}

/** Record what a call would send, and only then run the recipient policy: a refused write is audited with who it was for. */
function checkContent(
  options: WorkToolsOptions,
  trace: MutationTrace,
  payload: JsonObject,
  draft?: WorkDraft,
): Pick<RenderedDraft, "payloadDigest" | "recipients"> {
  const content = { payloadDigest: computePayloadDigest(payload), recipients: extractDraftRecipients(payload) };
  traceContent(trace, content);
  if (draft) Object.assign(trace.record, { draftId: draft.draftId, revision: draft.revision });
  assertRecipientsAllowed(options, payload, content.recipients);
  return content;
}

function approvalOf(draft: WorkDraft): WorkDraftApproval {
  return {
    draftId: draft.draftId,
    revision: draft.revision,
    payloadDigest: draft.payloadDigest,
    identityKey: draft.identityKey,
    policyRevision: draft.policyRevision,
    approvedAt: new Date().toISOString(),
  };
}

/**
 * Obtain approval of the draft and record a yes on it. In kernel mode the approval is the allowed
 * `tool.call` ask, for exactly the digest it named. In service mode it is the host's approval check;
 * without one, a draft already approved stays approved.
 */
async function obtainApproval(run: MutationRun, draft: WorkDraft): Promise<{ readonly draft: WorkDraft; readonly approved: boolean }> {
  const { options, adapter, op, context, kernelAsk } = run;
  let approval: WorkDraftApproval;
  if (kernelAsk) {
    assertIdentityActive(adapter.identity);
    if (draft.payloadDigest !== kernelAsk.payloadDigest) {
      throw new WorkToolError("ERR_PRISM_WORK_DRAFT_DIGEST", "The content changed after it was approved; nothing was sent");
    }
    approval = { ...approvalOf(draft), via: "kernel", toolCallId: context.toolCallId };
  } else {
    if (!options.approval) return { draft, approved: draft.status === "approved" };
    const decision = await options.approval.isApproved({
      draftId: draft.draftId,
      op,
      identity: adapter.identity,
      revision: draft.revision,
      payloadDigest: draft.payloadDigest,
      recipients: draft.recipients,
      policyRevision: draft.policyRevision,
    } satisfies WorkApprovalCheckInput);
    if (decision === true) {
      approval = approvalOf(draft);
    } else if (typeof decision === "object" && decision !== null) {
      validateApproval(draft, decision, { policyRevision: draft.policyRevision });
      approval = decision;
    } else {
      return { draft, approved: false };
    }
  }
  const next = await (adapter.approveDraft ? adapter.approveDraft(approval) : adapter.markDraft(draft.draftId, "approved"));
  return { draft: next, approved: next.status === "approved" };
}

function pendingApproval({ trace }: MutationRun, draft: WorkDraft): PendingApproval {
  trace.record.status = "pending_approval";
  return {
    draftId: draft.draftId,
    revision: draft.revision,
    payloadDigest: draft.payloadDigest,
    status: "pending_approval",
    untrusted: true,
  };
}

/** Who holds the once-only claim of a run, and how its outcome is recorded there. */
interface RunClaim {
  /** The draft status after a retryable failure. */
  readonly retryStatus: WorkDraft["status"];
  complete(result: WorkMutationResult): Promise<unknown>;
  fail(status: "failed_retryable" | "failed_terminal", code: string): Promise<unknown>;
  markUnknown(): Promise<unknown>;
}

/**
 * Kernel mode: the kernel's effect store claims the call, so nothing is recorded here. A retryable
 * failure needs a new ask, and leaves no approved draft another agent on the same store could send.
 */
const KERNEL_CLAIM: RunClaim = {
  retryStatus: "pending_approval",
  complete: async () => undefined,
  fail: async () => undefined,
  markUnknown: async () => undefined,
};

/**
 * Run an approved draft under a claim on its revision: claim, move the draft `approved → executing`
 * (compare-and-set on the token read with the draft), run, mark executed, complete. A call that finds
 * the claim taken, or loses the compare-and-set, runs nothing and returns `duplicate`.
 */
async function runClaimed(run: MutationRun, approved: WorkDraft): Promise<unknown> {
  const { adapter } = run;
  if (approved.approval) {
    validateApproval(approved, approved.approval, { policyRevision: approved.policyRevision });
  }
  assertIdentityActive(adapter.identity);
  traceApproval(run, approved);

  const claimed = run.kernelAsk ? { claim: KERNEL_CLAIM } : await beginClaim(run, approved);
  if ("existing" in claimed) return existingMutationResult(run, claimed.existing, approved.draftId);
  const { claim } = claimed;

  let draft: WorkDraft;
  try {
    draft = await adapter.markDraft(approved.draftId, "executing", undefined, approved.concurrencyToken);
  } catch (error) {
    if (!isDraftConflict(error)) {
      await claim?.fail("failed_retryable", errorCode(error));
      if (claim && claim.retryStatus !== "approved") await markDraftBestEffort(adapter, approved.draftId, claim.retryStatus);
      throw error;
    }
    // Another call (another session on a shared durable draft) moved the draft first.
    await claim?.fail("failed_terminal", error.code);
    return duplicate(run, { draftId: approved.draftId });
  }
  return sendDraft(run, claim, draft);
}

/**
 * Send a draft this call moved to `executing`, after the host's outbound check, and record the outcome on
 * the draft, the claim and the audit record.
 */
async function sendDraft(run: MutationRun, claim: RunClaim | undefined, executing: WorkDraft): Promise<unknown> {
  const { adapter, op, context, trace } = run;
  let draft = executing;
  let resourceId: string | undefined;
  try {
    const payload = await inspectOutbound(run, draft.payload);
    const sent = run.recheckTarget ? { ...payload, ...(await readUnchangedTarget(run, payload)) } : payload;
    trace.dispatched = true;
    const value = await adapter.runOp(op as never, sent, context.signal, context);
    trace.sent = true;
    const id = (value as { id?: unknown } | null | undefined)?.id;
    if (typeof id === "string") resourceId = id;
    draft = await adapter.markDraft(draft.draftId, "executed");
  } catch (error) {
    throw claim ? await recordClaimFailure(run, claim, draft.draftId, error) : error;
  }
  trace.record.status = "executed";
  if (resourceId !== undefined) trace.record.resourceId = resourceId;
  const resource = resourceId === undefined ? {} : { resourceId };
  await claim?.complete({ draftId: draft.draftId, ...resource });
  return { draftId: draft.draftId, revision: draft.revision, ...resource, status: "executed", untrusted: true as const };
}

/**
 * Read what the write acts on once more and compare it with what was approved: a guest invited since then
 * would be notified without a check. Nothing has been sent yet when this throws. Returns what only the send
 * uses: the guest entries as the provider has them now.
 */
async function readUnchangedTarget({ adapter, op, context }: MutationRun, payload: JsonObject): Promise<JsonObject> {
  if (!adapter.readTarget) throw new WorkToolError("ERR_PRISM_WORK_CAPABILITY", `The adapter cannot read what ${op} acts on`);
  const { stored, atSend } = splitTarget(await adapter.readTarget(op as never, payload, context.signal, context));
  for (const [key, value] of Object.entries(stored)) {
    if (payload[key] === undefined || JSON.stringify(canonicalJson(value)) !== JSON.stringify(canonicalJson(payload[key]))) {
      throw new WorkToolError(
        "ERR_PRISM_WORK_DRAFT_DIGEST",
        "The event or its guests changed after the draft was made; start again without draftId",
      );
    }
  }
  return atSend;
}

/** The approval a run relies on: this call's ask in kernel mode, else the one recorded on the draft. */
function traceApproval({ trace, kernelAsk, context }: MutationRun, approved: WorkDraft): void {
  const recorded = approved.approval;
  trace.record.approval = kernelAsk
    ? { via: "kernel", toolCallId: context.toolCallId, approvedAt: new Date().toISOString() }
    : {
        via: recorded?.via ?? "service",
        ...(recorded?.toolCallId === undefined ? {} : { toolCallId: recorded.toolCallId }),
        ...(recorded?.approvedAt === undefined ? {} : { approvedAt: recorded.approvedAt }),
      };
}

/** Claim the draft revision in the host's idempotency store. A store that returns no claim token records no transition. */
async function beginClaim(
  { options, adapter, op, context }: MutationRun,
  approved: WorkDraft,
): Promise<{ readonly claim: RunClaim | undefined } | { readonly existing: WorkMutationRecord }> {
  const callKey = context.idempotencyKey;
  const store = options.idempotencyStore;
  if (!callKey || !store) {
    throw new WorkToolError("ERR_PRISM_WORK_IDEMPOTENCY", "approved mutation requires core idempotency key and store");
  }
  const key: WorkMutationKey = {
    identity: adapter.identity,
    key: draftClaimKey(adapter.provider, approved.draftId, approved.revision),
    op,
    signal: context.signal,
    caller: context,
  };
  const limits = resolveWorkLimits(options.limits);
  if (
    Buffer.byteLength(key.key, "utf8") > limits.maxIdempotencyKeyBytes ||
    Buffer.byteLength(callKey, "utf8") > limits.maxIdempotencyKeyBytes
  ) {
    throw new WorkToolError("ERR_PRISM_WORK_LIMIT", "Idempotency key exceeds maxIdempotencyKeyBytes");
  }
  const { outcome, record } = await store.begin({ ...key, callKey, maxAttempts: limits.maxRetries + 1 });
  if (outcome === "existing") return { existing: record };
  return { claim: record.claimToken ? storeClaim(store, key, record.claimToken, record.version) : undefined };
}

function storeClaim(store: IdempotencyStore, key: WorkMutationKey, claimToken: string, expectedVersion: number): RunClaim {
  // Without the call's signal: the outcome of an aborted call is recorded too.
  const { signal: _callSignal, ...claimed } = key;
  const input = { ...claimed, claimToken, expectedVersion };
  return {
    retryStatus: "approved",
    complete: (result) => store.complete({ ...input, result }),
    fail: (status, code) => store.fail({ ...input, status, failure: { code } }),
    markUnknown: () => store.markUnknown({ ...input, failure: { code: "ERR_PRISM_WORK_IDEMPOTENCY_UNKNOWN" } }),
  };
}

function duplicate({ trace }: MutationRun, result: WorkMutationResult): DuplicateResult {
  trace.record.status = "duplicate";
  if (result.resourceId !== undefined) trace.record.resourceId = result.resourceId;
  return { ...result, status: "duplicate", untrusted: true };
}

/**
 * A call on a draft that is executing or executed runs nothing: it reads the claim record of the
 * draft's revision and returns the first result as `duplicate`, or `ERR_PRISM_WORK_IDEMPOTENCY_UNKNOWN`
 * for an unknown outcome. With no completed record here (another session ran it, or is running it)
 * the result is `duplicate` with the draft id only.
 */
async function replayDraftRun(run: MutationRun, draft: WorkDraft): Promise<DuplicateResult> {
  const { options, adapter, op } = run;
  const store = run.kernelAsk ? undefined : options.idempotencyStore;
  const record = store
    ? await store.get({ identity: adapter.identity, key: draftClaimKey(adapter.provider, draft.draftId, draft.revision), op })
    : undefined;
  if (record?.status === "unknown") {
    throw new WorkToolError("ERR_PRISM_WORK_IDEMPOTENCY_UNKNOWN", "mutation outcome requires reconciliation");
  }
  return duplicate(run, record?.status === "completed" && record.result ? record.result : { draftId: draft.draftId });
}

/**
 * Record a failed run on the claim and the draft, and return the error the model sees. A retryable
 * failure lets the draft be sent again (in service mode it stays `approved`, in kernel mode it needs a
 * new ask); a terminal one marks it `rejected` (the failure code is on the claim record). An error before
 * the send is one of the two; an unclassified one after it, and any error after the provider accepted the
 * write, is an unknown outcome.
 */
async function recordClaimFailure({ adapter, trace }: MutationRun, claim: RunClaim, draftId: string, error: unknown): Promise<unknown> {
  const classify = trace.dispatched ? failureClass : failureBeforeSend;
  const failure = trace.sent ? undefined : classify(error);
  if (failure) {
    await claim.fail(failure, errorCode(error));
    await markDraftBestEffort(adapter, draftId, failure === "failed_retryable" ? claim.retryStatus : "rejected");
    return classifiedError(error, failure);
  }
  await claim.markUnknown();
  await markDraftBestEffort(adapter, draftId, "unknown");
  return error;
}

async function markDraftBestEffort(adapter: WorkAdapter, draftId: string, status: WorkDraft["status"]): Promise<void> {
  try {
    await adapter.markDraft(draftId, status);
  } catch {
    // The run's own failure is what the caller reports. A draft that stays `executing` is never run again.
  }
}

function existingMutationResult(run: MutationRun, record: WorkMutationRecord, draftId: string): DuplicateResult {
  if (record.status === "completed" && record.result) return duplicate(run, record.result);
  if (record.status === "unknown") {
    throw new WorkToolError("ERR_PRISM_WORK_IDEMPOTENCY_UNKNOWN", "mutation outcome requires reconciliation");
  }
  // Another call holds the claim and is running the draft now.
  if (record.status === "in_progress") return duplicate(run, { draftId });
  throw new WorkToolError("ERR_PRISM_WORK_IDEMPOTENCY", "mutation is not available for replay");
}
