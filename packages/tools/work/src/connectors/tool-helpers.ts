import { createHash } from "node:crypto";
import { type JsonObject, type JsonValue, type ToolExecutionContext, type ToolResult, UNTRUSTED_EXTERNAL_TRUST } from "@arnilo/prism";
import { type ArtifactBodyRef } from "@arnilo/prism/artifacts";
import { resolveSandboxPath } from "../tools/filesystem.js";
import { asRecord, optString, reqString } from "./args.js";
import { decodeCursor, encodeCursor } from "./cursor.js";
import { computePayloadDigest, extractDraftRecipients, validateApproval } from "./draft-transitions.js";
import { WorkToolError } from "./errors.js";
import { artifactRef, sha256 } from "./file-bytes.js";
import { identityKey } from "./idempotency.js";
import { assertIdentityActive } from "./identity.js";
import { resolveWorkLimits } from "./limits.js";
import type { WorkPageInfo } from "./normalize.js";
import type {
  GoogleWorkspaceAdapter,
  Microsoft365Adapter,
  WorkApprovalCheckInput,
  WorkDraft,
  WorkDraftApproval,
  WorkMutationKey,
  WorkMutationRecord,
  WorkMutationTransitionInput,
  WorkProvider,
  WorkToolsOptions,
} from "./types.js";
export function objectSchema(properties: JsonObject, required: readonly string[]): JsonObject {
  return { type: "object", properties, required: [...required], additionalProperties: false };
}

/**
 * The schema of a connector write tool (plan 265 Task 6): its own properties plus `draftId` and
 * `revision`, so every write tool can resume a draft. No property is required by the schema, since a
 * resume passes only `draftId`; the tool checks its required fields with `requireUnlessDraft`.
 */
export function writeToolSchema(properties: JsonObject): JsonObject {
  return objectSchema({ ...properties, draftId: { type: "string" }, revision: { type: "integer", minimum: 1 } }, []);
}

/** A write call that names no draft must carry each required field as a non-empty string. */
export function requireUnlessDraft(args: JsonObject, required: readonly string[]): void {
  if (optString(args, "draftId")) return;
  for (const field of required) reqString(args, field);
}

/** The schema of a connector list tool: its own properties plus `cursor`. */
export function listToolSchema(properties: JsonObject, required: readonly string[] = []): JsonObject {
  return objectSchema({ ...properties, cursor: { type: "string" } }, required);
}

/**
 * The adapter arguments of a list call: `cursor` decoded to the provider's `pageToken` (only a cursor
 * this tool returned is accepted); a `pageToken` the model supplied directly is dropped.
 */
export function listArgs(tool: string, args: JsonObject): JsonObject {
  const { cursor, pageToken: _p, ...rest } = args;
  return cursor === undefined ? rest : { ...rest, pageToken: decodeCursor(tool, cursor) };
}

/** The paging fields of a list result: the adapter's `nextPageToken` as a cursor bound to `tool`, and its `truncated`. */
export function listPageInfo(tool: string, raw: unknown): WorkPageInfo {
  const rec = asRecord(raw);
  const token = typeof rec?.nextPageToken === "string" && rec.nextPageToken ? rec.nextPageToken : undefined;
  return { ...(token ? { nextCursor: encodeCursor(tool, token) } : {}), ...(rec?.truncated === true ? { truncated: true } : {}) };
}

export const ARTIFACT: JsonObject = {
  type: "object",
  properties: {
    tenantId: { type: "string" },
    accountId: { type: "string" },
    userId: { type: "string" },
    artifactId: { type: "string" },
    threadId: { type: "string" },
    version: { type: "integer", minimum: 1 },
    mime: { type: "string" },
    size: { type: "integer", minimum: 0 },
    hash: { type: "string", pattern: "^[0-9a-f]{64}$" },
  },
  required: ["tenantId", "artifactId", "threadId", "version", "mime", "size", "hash"],
  additionalProperties: false,
};

function artifactJson(ref: ArtifactBodyRef): JsonObject {
  const tenantId = ref.tenantId;
  const accountId = ref.accountId;
  const userId = ref.userId;
  return {
    ...(tenantId === undefined ? {} : { tenantId }),
    ...(accountId === undefined ? {} : { accountId }),
    ...(userId === undefined ? {} : { userId }),
    artifactId: ref.artifactId,
    threadId: ref.threadId,
    version: ref.version,
    mime: ref.mime,
    size: ref.size,
    hash: ref.hash,
  };
}

/**
 * Count the upload sources the model named. The model names a file only as a contained
 * `sandboxPath` or an `artifact`; a raw host `filePath` is refused.
 */
export function sourceCount(args: JsonObject): number {
  if (args.filePath !== undefined) {
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", "filePath is not accepted; name the file as sandboxPath or artifact");
  }
  return Number(args.artifact !== undefined) + Number(args.sandboxPath !== undefined);
}

function fileLimit(options: WorkToolsOptions): number {
  return resolveWorkLimits(options.limits).maxFileBytes;
}

export async function fileDraftPayload(
  options: WorkToolsOptions,
  provider: WorkProvider,
  args: JsonObject,
  context: ToolExecutionContext,
): Promise<JsonObject> {
  if (sourceCount(args) !== 1) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "provide exactly one of artifact or sandboxPath");
  const maxBytes = fileLimit(options);
  const { sandboxPath, ...payload } = args;
  if (args.artifact !== undefined) {
    const artifact = artifactRef(args.artifact);
    if (artifact.size > maxBytes) throw new WorkToolError("ERR_PRISM_WORK_LIMIT", "File exceeds byte limit");
    if (provider === "microsoft365") reqString(args, "name");
    return { ...payload, artifact: artifactJson(artifact), contentHash: artifact.hash, byteLength: artifact.size };
  }
  if (sandboxPath !== undefined) {
    if (typeof sandboxPath !== "string" || !sandboxPath)
      throw new WorkToolError("ERR_PRISM_WORK_INPUT", "sandboxPath must be a non-empty string");
    if (!options.filesystem) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "sandboxPath requires a configured filesystem");
    const filePath = await resolveSandboxPath(options.filesystem, sandboxPath);
    const bytes = await options.filesystem.readFile(filePath, { maxBytes, signal: context.signal });
    if (bytes.byteLength > maxBytes) throw new WorkToolError("ERR_PRISM_WORK_LIMIT", "File exceeds byte limit");
    const contentHash = sha256(bytes);
    if (!options.artifacts) return { ...payload, filePath, contentHash, byteLength: bytes.byteLength };
    const artifact = options.artifacts.createRef({
      context,
      provider,
      mime: "application/octet-stream",
      byteLength: bytes.byteLength,
      contentHash,
    });
    await options.artifacts.bodies.put(artifact, bytes, { signal: context.signal });
    if (provider === "microsoft365") reqString(args, "name");
    return { ...payload, artifact: artifactJson(artifact), contentHash, byteLength: bytes.byteLength };
  }
  throw new WorkToolError("ERR_PRISM_WORK_INPUT", "provide exactly one of artifact or sandboxPath");
}

export async function fileGet(
  options: WorkToolsOptions,
  adapter: WorkAdapter,
  provider: WorkProvider,
  args: JsonObject,
  context: ToolExecutionContext,
): Promise<JsonObject> {
  const itemId = reqString(args, "id");
  const destPath = optString(args, "destPath");
  if (destPath === "") throw new WorkToolError("ERR_PRISM_WORK_INPUT", "destPath must be a non-empty string");
  if (!destPath && !options.artifacts)
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", "file get requires destPath or a configured artifact store");
  if (!options.scanAttachment) throw new WorkToolError("ERR_PRISM_WORK_POLICY", "file get requires an attachment scan");
  const raw = await adapter.runOp("file.get" as never, { id: itemId }, context.signal, context);
  if (!(raw instanceof Uint8Array)) throw new WorkToolError("ERR_PRISM_WORK_HTTP", "Connector file download was not bytes");
  const maxBytes = fileLimit(options);
  if (raw.byteLength > maxBytes) throw new WorkToolError("ERR_PRISM_WORK_LIMIT", "File exceeds byte limit");
  await options.scanAttachment({ bytes: raw.byteLength, name: itemId });
  const contentHash = sha256(raw);
  const artifacts = options.artifacts;
  const artifact = artifacts?.createRef({
    context,
    provider,
    itemId,
    mime: "application/octet-stream",
    byteLength: raw.byteLength,
    contentHash,
  });
  if (artifact && artifacts) await artifacts.bodies.put(artifact, raw, { signal: context.signal });
  const path =
    destPath === undefined
      ? undefined
      : await (async () => {
          if (!options.filesystem) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "destPath requires a configured filesystem");
          const target = await resolveSandboxPath(options.filesystem, destPath);
          await options.filesystem.writeFile(target, raw, { maxBytes, signal: context.signal });
          return target;
        })();
  return {
    ...(artifact === undefined ? {} : { artifact: artifactJson(artifact) }),
    ...(path === undefined ? {} : { path }),
    byteLength: raw.byteLength,
    contentHash,
    untrusted: true,
  };
}

/** Run a list operation with the tool's cursor and return its normalized page with the paging fields. */
export async function listResult<T>(
  adapter: WorkAdapter,
  op: string,
  tool: string,
  args: JsonObject,
  context: ToolExecutionContext,
  normalize: (provider: WorkProvider, raw: unknown, info: WorkPageInfo) => T,
): Promise<ToolResult> {
  const raw = await adapter.runOp(op as never, listArgs(tool, args), context.signal, context);
  return result(context, tool, adapter.provider, normalize(adapter.provider, raw, listPageInfo(tool, raw)));
}

export function result(context: ToolExecutionContext, name: string, provider: WorkProvider, value: unknown): ToolResult {
  // No banner here: the kernel wraps untrusted results (UNTRUSTED_EXTERNAL_TRUST) in its envelope.
  return { toolCallId: context.toolCallId, name, value, metadata: { trust: UNTRUSTED_EXTERNAL_TRUST, provider } };
}

function splitAddresses(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

/** The `to`, `cc` and `bcc` addresses of a mail draft payload, for the recipient policy. */
export function draftRecipients(payload: JsonObject): string[] {
  return [...splitAddresses(payload.to), ...splitAddresses(payload.cc), ...splitAddresses(payload.bcc)];
}

/**
 * Merge a draft tool's arguments over the draft named by `draftId`, if any: each field takes the
 * argument when present, else the draft's value. A required field missing from both is
 * `ERR_PRISM_WORK_INPUT`. Returns the payload with `draftId` and `revision` carried through.
 */
export async function mergeDraftArgs(
  args: JsonObject,
  adapter: Pick<Microsoft365Adapter | GoogleWorkspaceAdapter, "getDraft">,
  spec: { readonly fields: readonly string[]; readonly required: readonly string[] },
): Promise<JsonObject> {
  const draftId = optString(args, "draftId");
  const existing = draftId ? await adapter.getDraft(draftId) : undefined;
  const payload: Record<string, JsonValue> = {};
  for (const field of spec.fields) {
    const prior = existing?.payload[field];
    const value = optString(args, field) ?? (typeof prior === "string" && prior ? prior : undefined);
    if (value !== undefined) payload[field] = value;
    else if (spec.required.includes(field)) throw new WorkToolError("ERR_PRISM_WORK_INPUT", `${field} must be a non-empty string`);
  }
  if (draftId) payload.draftId = draftId;
  if (typeof args.revision === "number") payload.revision = args.revision;
  return payload;
}

export function assertExternalAllowed(options: WorkToolsOptions, addresses: readonly string[]): void {
  const policy = options.externalRecipients;
  for (const address of addresses) {
    if (!policy?.allow(address)) {
      throw new WorkToolError("ERR_PRISM_WORK_POLICY", `External recipient denied: ${address}`);
    }
  }
}

type WorkAdapter = Microsoft365Adapter | GoogleWorkspaceAdapter;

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

/**
 * Run a write operation through its draft: load or create the draft, obtain approval, then run it
 * under an idempotency claim. Order: recipient policy before approval, approval before claim. A
 * draft that is executing or executed is not run again: the call reads the claim record.
 */
export async function executeApprovedMutation(
  options: WorkToolsOptions,
  adapter: WorkAdapter,
  op: string,
  payload: JsonObject,
  context: ToolExecutionContext,
): Promise<unknown> {
  const loaded = await loadOrCreateDraft(options, adapter, op, payload, context);
  if (isRunning(loaded)) return replayDraftRun(options, adapter, op, loaded);
  const outcome = await approveOnce(options, adapter, op, loaded);
  if ("status" in outcome) return outcome;
  return outcome.approved ? runClaimed(options, adapter, op, outcome.draft, context) : pendingApproval(outcome.draft);
}

/**
 * `obtainApproval`, retried when a concurrent call approved the draft, or moved it to executing,
 * between the load and the approval (a compare-and-set conflict): the draft is read again; a running
 * draft is replayed as `duplicate`, the same revision is approved once more (at most twice).
 */
async function approveOnce(
  options: WorkToolsOptions,
  adapter: WorkAdapter,
  op: string,
  loaded: WorkDraft,
): Promise<Awaited<ReturnType<typeof obtainApproval>> | DuplicateResult> {
  let draft = loaded;
  for (let attempt = 0; ; attempt++) {
    try {
      return await obtainApproval(options, adapter, op, draft);
    } catch (error) {
      const latest = isDraftConflict(error) && attempt < 2 ? await adapter.getDraft(loaded.draftId) : undefined;
      if (latest && isRunning(latest)) return replayDraftRun(options, adapter, op, latest);
      if (latest?.revision !== loaded.revision || latest.payloadDigest !== loaded.payloadDigest) throw error;
      draft = latest;
    }
  }
}

function isRunning(draft: WorkDraft): boolean {
  return draft.status === "executing" || draft.status === "executed";
}

function isDraftConflict(error: unknown): error is WorkToolError {
  return error instanceof WorkToolError && error.code === "ERR_PRISM_WORK_DRAFT_CONFLICT";
}

/**
 * The idempotency key an approved draft runs under (plan 265 Task 4): one claim per draft revision,
 * so two calls, or two sessions, on the same approved draft run it once.
 */
function draftClaimKey(provider: WorkProvider, draftId: string, revision: number): string {
  return `draft:${provider}:${draftId}@${revision}`;
}

/**
 * The id of the draft a call without `draftId` creates, derived from the kernel's per-call key, so a
 * replay of the same call (after a crash or resume) finds its own draft instead of creating and
 * running a second one. Without a kernel key the store picks a random id.
 */
function callDraftId(adapter: WorkAdapter, op: string, context: ToolExecutionContext): string | undefined {
  if (!context.idempotencyKey) return undefined;
  const hash = createHash("sha256")
    .update(`${identityKey(adapter.identity)}\0${op}\0${context.idempotencyKey}`)
    .digest("hex");
  return `call_${hash.slice(0, 32)}`;
}

/**
 * Load the draft named by `payload.draftId` (identity, revision and status checks), merge the
 * arguments over it, run the recipient policy on a changed payload and save it; with no `draftId`,
 * run the recipient policy and create a draft.
 */
async function loadOrCreateDraft(
  options: WorkToolsOptions,
  adapter: WorkAdapter,
  op: string,
  payload: JsonObject,
  context: ToolExecutionContext,
): Promise<WorkDraft> {
  const draftId = typeof payload.draftId === "string" && payload.draftId.trim() ? payload.draftId.trim() : undefined;
  const expectedRevision = typeof payload.revision === "number" ? payload.revision : undefined;
  const { draftId: _d, revision: _r, idempotencyKey: _i, ...cleanPayload } = payload;
  const callId = draftId ? undefined : callDraftId(adapter, op, context);
  let existing = await adapter.getDraft(draftId ?? callId ?? "");
  if (!existing) {
    if (draftId) throw new WorkToolError("ERR_PRISM_WORK_DRAFT", `Draft ${draftId} not found`);
    assertDraftRecipientsAllowed(options, cleanPayload);
    if (!callId) return adapter.createDraft(op as never, cleanPayload);
    try {
      return await adapter.createDraft(op as never, cleanPayload, { draftId: callId });
    } catch (error) {
      // A simultaneous replay of the same call created the draft first: use it.
      existing = isDraftConflict(error) ? await adapter.getDraft(callId) : undefined;
      if (!existing) throw error;
    }
  }
  assertDraftUsable(adapter, existing, expectedRevision);
  if (isRunning(existing)) return existing;
  if (Object.keys(cleanPayload).length === 0) return existing;
  const mergedPayload: JsonObject = { ...existing.payload, ...cleanPayload };
  if (computePayloadDigest(mergedPayload) === existing.payloadDigest) return existing;
  assertDraftRecipientsAllowed(options, mergedPayload);
  return adapter.updateDraft
    ? adapter.updateDraft(existing.draftId, mergedPayload, { expectedRevision: existing.revision })
    : adapter.createDraft(op as never, mergedPayload);
}

function assertDraftUsable(adapter: WorkAdapter, existing: WorkDraft, expectedRevision: number | undefined): void {
  if (existing.identityKey !== identityKey(adapter.identity)) {
    throw new WorkToolError("ERR_PRISM_WORK_IDENTITY", "Draft identity mismatch");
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

function assertDraftRecipientsAllowed(options: WorkToolsOptions, payload: JsonObject): void {
  const recipients = extractDraftRecipients(payload);
  if (recipients.length > 0) assertExternalAllowed(options, recipients);
}

/**
 * Ask the host's approval check (when configured) and record a yes on the draft. Returns the
 * latest draft and whether it is approved. Without an approval check, a draft
 * already approved stays approved.
 */
async function obtainApproval(
  options: WorkToolsOptions,
  adapter: WorkAdapter,
  op: string,
  draft: WorkDraft,
): Promise<{ readonly draft: WorkDraft; readonly approved: boolean }> {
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
  let approval: WorkDraftApproval;
  if (decision === true) {
    approval = {
      draftId: draft.draftId,
      revision: draft.revision,
      payloadDigest: draft.payloadDigest,
      identityKey: draft.identityKey,
      policyRevision: draft.policyRevision,
      approvedAt: new Date().toISOString(),
    };
  } else if (typeof decision === "object" && decision !== null) {
    validateApproval(draft, decision, { policyRevision: draft.policyRevision });
    approval = decision;
  } else {
    return { draft, approved: false };
  }
  const next = await (adapter.approveDraft ? adapter.approveDraft(approval) : adapter.markDraft(draft.draftId, "approved"));
  return { draft: next, approved: next.status === "approved" };
}

function pendingApproval(draft: WorkDraft): PendingApproval {
  return {
    draftId: draft.draftId,
    revision: draft.revision,
    payloadDigest: draft.payloadDigest,
    status: "pending_approval",
    untrusted: true,
  };
}

/**
 * Run an approved draft under an idempotency claim on its revision: claim, move the draft
 * `approved → executing` (compare-and-set on the token read with the draft), run, mark executed,
 * complete. A call that finds the claim taken, or loses the compare-and-set, runs nothing and
 * returns `duplicate`. On a thrown error, a retryable failure puts the draft back to approved, a
 * terminal one marks it rejected, anything else is recorded as unknown (`recordClaimFailure`).
 */
async function runClaimed(
  options: WorkToolsOptions,
  adapter: WorkAdapter,
  op: string,
  approved: WorkDraft,
  context: ToolExecutionContext,
): Promise<unknown> {
  if (approved.approval) {
    validateApproval(approved, approved.approval, { policyRevision: approved.policyRevision });
  }
  assertIdentityActive(adapter.identity);

  const callKey = context.idempotencyKey;
  const store = options.idempotencyStore;
  if (!callKey || !store) {
    throw new WorkToolError("ERR_PRISM_WORK_IDEMPOTENCY", "approved mutation requires core idempotency key and store");
  }
  const key = claimKeyInput(adapter, op, approved, context);
  const limits = resolveWorkLimits(options.limits);
  if (
    Buffer.byteLength(key.key, "utf8") > limits.maxIdempotencyKeyBytes ||
    Buffer.byteLength(callKey, "utf8") > limits.maxIdempotencyKeyBytes
  ) {
    throw new WorkToolError("ERR_PRISM_WORK_LIMIT", "Idempotency key exceeds maxIdempotencyKeyBytes");
  }
  const claim = await store.begin({ ...key, callKey, maxAttempts: limits.maxRetries + 1 });
  if (claim.outcome === "existing") return existingMutationResult(claim.record, approved.draftId);
  const claimInput = claim.record.claimToken
    ? { ...key, claimToken: claim.record.claimToken, expectedVersion: claim.record.version }
    : undefined;

  let draft: WorkDraft;
  try {
    draft = await adapter.markDraft(approved.draftId, "executing", undefined, approved.concurrencyToken);
  } catch (error) {
    if (!isDraftConflict(error)) {
      if (claimInput) await store.fail({ ...claimInput, status: "failed_retryable", failure: { code: errorCode(error) } });
      throw error;
    }
    // Another call (another session on a shared durable draft) moved the draft first.
    if (claimInput) await store.fail({ ...claimInput, status: "failed_terminal", failure: { code: error.code } });
    return { draftId: approved.draftId, status: "duplicate", untrusted: true } satisfies DuplicateResult;
  }
  let resourceId: string | undefined;
  try {
    const value = await adapter.runOp(op as never, draft.payload, context.signal, context);
    draft = await adapter.markDraft(draft.draftId, "executed");
    const id = (value as { id?: unknown } | null | undefined)?.id;
    if (typeof id === "string") resourceId = id;
  } catch (error) {
    throw claimInput ? await recordClaimFailure(adapter, store, claimInput, draft.draftId, error) : error;
  }
  const result = { draftId: draft.draftId, revision: draft.revision, ...(resourceId === undefined ? {} : { resourceId }) };
  if (claimInput) {
    await store.complete({ ...claimInput, result: { draftId: result.draftId, ...(resourceId ? { resourceId } : {}) } });
  }
  return { ...result, status: "executed", untrusted: true as const };
}

function claimKeyInput(adapter: WorkAdapter, op: string, draft: WorkDraft, context: ToolExecutionContext): WorkMutationKey {
  return {
    identity: adapter.identity,
    key: draftClaimKey(adapter.provider, draft.draftId, draft.revision),
    op,
    signal: context.signal,
    caller: context,
  };
}

function errorCode(error: unknown): string {
  return error instanceof WorkToolError ? error.code : "ERR_PRISM_WORK_DRAFT";
}

/**
 * A call on a draft that is executing or executed runs nothing: it reads the claim record of the
 * draft's revision and returns the first result as `duplicate`, or `ERR_PRISM_WORK_IDEMPOTENCY_UNKNOWN`
 * for an unknown outcome. With no completed record here (another session ran it, or is running it)
 * the result is `duplicate` with the draft id only.
 */
async function replayDraftRun(options: WorkToolsOptions, adapter: WorkAdapter, op: string, draft: WorkDraft): Promise<DuplicateResult> {
  const store = options.idempotencyStore;
  const record = store
    ? await store.get({ identity: adapter.identity, key: draftClaimKey(adapter.provider, draft.draftId, draft.revision), op })
    : undefined;
  if (record?.status === "unknown") {
    throw new WorkToolError("ERR_PRISM_WORK_IDEMPOTENCY_UNKNOWN", "mutation outcome requires reconciliation");
  }
  if (record?.status === "completed" && record.result) return { ...record.result, status: "duplicate", untrusted: true };
  return { draftId: draft.draftId, status: "duplicate", untrusted: true };
}

/**
 * Record a failed run on the claim and the draft, and return the error the model sees. A retryable
 * failure puts the draft back to `approved`, so the next call claims it again; a terminal one marks
 * it `rejected` (the failure code is on the claim record); anything else is an unknown outcome.
 */
async function recordClaimFailure(
  adapter: WorkAdapter,
  store: NonNullable<WorkToolsOptions["idempotencyStore"]>,
  claimInput: WorkMutationTransitionInput,
  draftId: string,
  error: unknown,
): Promise<unknown> {
  const failure = classifiedFailure(error);
  if (failure) {
    await store.fail({ ...claimInput, ...failure });
    await markDraftBestEffort(adapter, draftId, failure.status === "failed_retryable" ? "approved" : "rejected");
    return classifiedError(error as WorkToolError, failure.status);
  }
  await store.markUnknown({ ...claimInput, failure: { code: "ERR_PRISM_WORK_IDEMPOTENCY_UNKNOWN" } });
  await markDraftBestEffort(adapter, draftId, "unknown");
  return error;
}

async function markDraftBestEffort(adapter: WorkAdapter, draftId: string, status: WorkDraft["status"]): Promise<void> {
  try {
    await adapter.markDraft(draftId, status);
  } catch {
    // ignore draft mark error
  }
}

/** The thrown error with its class named in the message; code, status and `retryAfterMs` kept. */
function classifiedError(error: WorkToolError, status: "failed_retryable" | "failed_terminal"): WorkToolError {
  const suffix = status === "failed_retryable" ? "; retry later" : "; the draft was not sent";
  return new WorkToolError(error.code, `${error.message}${suffix}`, {
    ...(error.status === undefined ? {} : { status: error.status }),
    ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
  });
}

function existingMutationResult(record: WorkMutationRecord, draftId: string): DuplicateResult {
  if (record.status === "completed" && record.result) {
    return { ...record.result, status: "duplicate", untrusted: true };
  }
  if (record.status === "unknown") {
    throw new WorkToolError("ERR_PRISM_WORK_IDEMPOTENCY_UNKNOWN", "mutation outcome requires reconciliation");
  }
  // Another call holds the claim and is running the draft now.
  if (record.status === "in_progress") return { draftId, status: "duplicate", untrusted: true };
  throw new WorkToolError("ERR_PRISM_WORK_IDEMPOTENCY", "mutation is not available for replay");
}

/**
 * Failure classes (plan 265 Task 5), by what is known to have reached the provider. Codes for
 * failures before any request or process left (input, policy, limits, argv, spawn, version,
 * capability) are terminal; a missing credential and a full CLI queue (`ERR_PRISM_WORK_BUSY`,
 * nothing spawned) are retryable. An HTTP status is retryable for 401/408/429 and terminal for any
 * other 4xx. Everything else (5xx, a network error or timeout after
 * the request was sent, a CLI non-zero exit) is unknown.
 */
const RETRYABLE_CODES: ReadonlySet<string> = new Set(["ERR_PRISM_WORK_CREDENTIAL", "ERR_PRISM_WORK_BUSY"]);
const TERMINAL_CODES: ReadonlySet<string> = new Set([
  "ERR_PRISM_WORK_INPUT",
  "ERR_PRISM_WORK_POLICY",
  "ERR_PRISM_WORK_LIMIT",
  "ERR_PRISM_WORK_ARGV",
  "ERR_PRISM_WORK_FORBIDDEN",
  "ERR_PRISM_WORK_SPAWN",
  "ERR_PRISM_WORK_VERSION",
  "ERR_PRISM_WORK_CAPABILITY",
]);
const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([401, 408, 429]);

function classifiedFailure(
  error: unknown,
): { readonly status: "failed_retryable" | "failed_terminal"; readonly failure: { readonly code: string } } | undefined {
  if (!(error instanceof WorkToolError)) return undefined;
  const failure = { code: error.code };
  if (error.status !== undefined) {
    if (RETRYABLE_STATUSES.has(error.status)) return { status: "failed_retryable", failure };
    if (error.status >= 400 && error.status < 500) return { status: "failed_terminal", failure };
    return undefined;
  }
  if (RETRYABLE_CODES.has(error.code)) return { status: "failed_retryable", failure };
  if (TERMINAL_CODES.has(error.code)) return { status: "failed_terminal", failure };
  return undefined;
}
