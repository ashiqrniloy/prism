import { createHash, randomUUID } from "node:crypto";
import type { JsonObject } from "@arnilo/prism";
import { WorkToolError } from "./errors.js";
import { identityKey } from "./idempotency.js";
import { type AgentIdentity, assertIdentityActive } from "./identity.js";
import type {
  WorkDraft,
  WorkDraftApproval,
  WorkDraftApproveInput,
  WorkDraftCreateInput,
  WorkDraftMarkInput,
  WorkDraftUpdateInput,
} from "./types.js";

// Draft state transitions shared by every draft store (plan 265 Task 2). Each function takes the
// current draft (or none) and the input, runs the identity, revision, concurrency-token, status and
// approval checks, and returns the next draft. Stores own only load, save, compare-and-set and body
// storage, so the checks cannot differ between the ephemeral and the durable store.

export function canonicalJson(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    // `fromEntries` defines every key as its own property, so the digest an approval names covers a `__proto__` key too.
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, item]) => [key, canonicalJson(item)]),
    );
  }
  throw new WorkToolError("ERR_PRISM_WORK_INPUT", "Draft payload must be JSON serializable");
}

export function computePayloadDigest(payload: JsonObject): string {
  const canonical = canonicalJson(payload);
  const json = JSON.stringify(canonical);
  return `sha256:${createHash("sha256").update(json).digest("hex")}`;
}

/**
 * Who a draft payload sends to, shares with or notifies, lower-cased: the mail addresses, a share's
 * `emailAddress`, the `domain` of a domain share, and the invited `attendees` and present `guests` of an event. The recipient policy checks each of them. An address
 * in angle brackets is taken out of them, so `<eve@evil.example>al@corp.example` cannot pass as one address.
 */
export function extractDraftRecipients(payload: JsonObject): readonly string[] {
  const recipients: string[] = [];
  const add = (val: unknown) => {
    if (typeof val === "string") {
      for (const part of val.split(/[,;<>\s]+/)) {
        const trimmed = part.trim().toLowerCase();
        if (trimmed && !recipients.includes(trimmed)) recipients.push(trimmed);
      }
    } else if (Array.isArray(val)) {
      for (const item of val) add(item);
    } else if (val !== null && typeof val === "object") {
      add((val as { readonly email?: unknown }).email);
    }
  };
  add(payload.to);
  add(payload.cc);
  add(payload.bcc);
  add(payload.emailAddress);
  add(payload.domain);
  add(payload.recipients);
  add(payload.attendees);
  add(payload.guests);
  add(payload.user);
  return Object.freeze(recipients);
}

function hasExpired({ expiresAt }: WorkDraftApproval, now: number = Date.now()): boolean {
  return expiresAt !== undefined && Date.parse(expiresAt) <= now;
}

export function validateApproval(
  draft: WorkDraft,
  approval: WorkDraftApproval,
  options?: { readonly policyRevision?: string; readonly now?: number },
): void {
  if (approval.draftId !== draft.draftId) {
    throw new WorkToolError("ERR_PRISM_WORK_DRAFT", `Approval draftId ${approval.draftId} does not match draft ${draft.draftId}`);
  }
  if (approval.revision !== draft.revision) {
    throw new WorkToolError(
      "ERR_PRISM_WORK_DRAFT_STALE",
      `Approval revision ${approval.revision} does not match draft revision ${draft.revision}`,
    );
  }
  if (approval.payloadDigest !== draft.payloadDigest) {
    throw new WorkToolError(
      "ERR_PRISM_WORK_DRAFT_DIGEST",
      `Approval payloadDigest ${approval.payloadDigest} does not match draft digest ${draft.payloadDigest}`,
    );
  }
  if (approval.identityKey && draft.identityKey && approval.identityKey !== draft.identityKey) {
    throw new WorkToolError("ERR_PRISM_WORK_IDENTITY", "Approval identity does not match draft identity");
  }
  if (hasExpired(approval, options?.now)) {
    throw new WorkToolError("ERR_PRISM_WORK_APPROVAL_EXPIRED", "Approval has expired");
  }
  const expectedPolicy = options?.policyRevision ?? draft.policyRevision;
  if (expectedPolicy !== undefined && approval.policyRevision !== expectedPolicy) {
    throw new WorkToolError(
      "ERR_PRISM_WORK_POLICY",
      `Policy revision changed (expected ${expectedPolicy}, got ${approval.policyRevision ?? "none"})`,
    );
  }
}

/** Checks every store runs before it loads anything: the identity is active and the call is not aborted. */
export function beginDraftCall(input: { readonly identity: AgentIdentity; readonly signal?: AbortSignal }): void {
  assertIdentityActive(input.identity);
  input.signal?.throwIfAborted();
}

/** The draft as `identity` may see it: `undefined` when it does not exist or belongs to another identity. */
export function readDraftValue(current: WorkDraft | undefined, identity: AgentIdentity): WorkDraft | undefined {
  return current && current.identityKey === identityKey(identity) ? current : undefined;
}

function requireOwnedDraft(current: WorkDraft | undefined, draftId: string, identity: AgentIdentity): WorkDraft {
  if (!current) {
    throw new WorkToolError("ERR_PRISM_WORK_DRAFT", `Draft ${draftId} not found`);
  }
  if (current.identityKey !== identityKey(identity)) {
    throw new WorkToolError("ERR_PRISM_WORK_IDENTITY", "Draft identity mismatch");
  }
  return current;
}

function assertNotExecuting(draft: WorkDraft): void {
  if (draft.status === "executing") {
    throw new WorkToolError("ERR_PRISM_WORK_DRAFT_CONFLICT", "Draft is executing");
  }
}

function assertConcurrencyToken(current: WorkDraft, expected: string | undefined): void {
  if (expected !== undefined && current.concurrencyToken !== expected) {
    throw new WorkToolError("ERR_PRISM_WORK_DRAFT_CONFLICT", "Draft concurrency token conflict");
  }
}

/** A new draft at revision 1, pending approval. `current` is the draft already stored under the id, if the store knows it. */
export function createDraftValue(
  current: WorkDraft | undefined,
  input: WorkDraftCreateInput & { readonly draftId: string },
  mode: "ephemeral" | "durable",
  now: string = new Date().toISOString(),
): WorkDraft {
  if (current) {
    throw new WorkToolError("ERR_PRISM_WORK_DRAFT_CONFLICT", `Draft ${input.draftId} already exists`);
  }
  const payloadDigest = computePayloadDigest(input.payload);
  const recipients = extractDraftRecipients(input.payload);
  return {
    draftId: input.draftId,
    provider: input.provider,
    op: input.op,
    identityKey: identityKey(input.identity),
    payload: { ...input.payload },
    revision: 1,
    payloadDigest,
    ...(recipients.length > 0 ? { recipients } : {}),
    createdAt: now,
    updatedAt: now,
    status: "pending_approval",
    concurrencyToken: randomUUID(),
    ...(input.policyRevision ? { policyRevision: input.policyRevision } : {}),
    mode,
  };
}

/** The next revision with a new payload; any approval is dropped. An executed draft cannot change. */
export function updateDraftValue(
  current: WorkDraft | undefined,
  input: WorkDraftUpdateInput,
  now: string = new Date().toISOString(),
): WorkDraft {
  const draft = requireOwnedDraft(current, input.draftId, input.identity);
  if (draft.status === "executed") {
    throw new WorkToolError("ERR_PRISM_WORK_DRAFT_EXECUTED", "Executed draft cannot be modified");
  }
  assertNotExecuting(draft);
  if (input.expectedRevision !== undefined && draft.revision !== input.expectedRevision) {
    throw new WorkToolError("ERR_PRISM_WORK_DRAFT_CONFLICT", "Draft revision conflict");
  }
  assertConcurrencyToken(draft, input.expectedConcurrencyToken);
  const payloadDigest = computePayloadDigest(input.payload);
  const recipients = extractDraftRecipients(input.payload);
  return {
    ...draft,
    payload: { ...input.payload },
    revision: draft.revision + 1,
    payloadDigest,
    recipients: recipients.length > 0 ? recipients : undefined,
    updatedAt: now,
    status: "pending_approval",
    approval: undefined,
    concurrencyToken: randomUUID(),
    ...(input.policyRevision ? { policyRevision: input.policyRevision } : {}),
  };
}

/**
 * The approved draft. Re-approving the same revision and digest returns `current` itself, so a
 * store can skip the save when `next === current`; an approval that has expired is replaced.
 */
export function approveDraftValue(
  current: WorkDraft | undefined,
  input: WorkDraftApproveInput,
  now: string = new Date().toISOString(),
): WorkDraft {
  const draft = requireOwnedDraft(current, input.draftId, input.identity);
  if (draft.status === "executed") {
    throw new WorkToolError("ERR_PRISM_WORK_DRAFT_EXECUTED", "Draft already executed");
  }
  if (draft.status === "rejected") {
    throw new WorkToolError("ERR_PRISM_WORK_DRAFT_REJECTED", "Draft was rejected");
  }
  assertNotExecuting(draft);
  assertConcurrencyToken(draft, input.expectedConcurrencyToken);
  validateApproval(draft, input.approval);
  if (
    draft.status === "approved" &&
    draft.approval &&
    draft.approval.revision === input.approval.revision &&
    draft.approval.payloadDigest === input.approval.payloadDigest &&
    !hasExpired(draft.approval)
  ) {
    return draft;
  }
  return {
    ...draft,
    status: "approved",
    approval: { ...input.approval, approvedAt: input.approval.approvedAt ?? now },
    updatedAt: now,
    concurrencyToken: randomUUID(),
  };
}

/**
 * The draft with a new status and concurrency token; `executed` stamps `executedAt`. Only an
 * approved draft moves to `executing`: that move, with the token read with the draft, is the
 * compare-and-set that lets one call run an approved draft.
 */
export function markDraftValue(
  current: WorkDraft | undefined,
  input: WorkDraftMarkInput,
  now: string = new Date().toISOString(),
): WorkDraft {
  const draft = requireOwnedDraft(current, input.draftId, input.identity);
  assertConcurrencyToken(draft, input.expectedConcurrencyToken);
  if (input.status === "executing" && draft.status !== "approved") {
    throw new WorkToolError("ERR_PRISM_WORK_DRAFT_CONFLICT", `Draft is ${draft.status}, not approved`);
  }
  return {
    ...draft,
    status: input.status,
    concurrencyToken: input.concurrencyToken ?? randomUUID(),
    updatedAt: now,
    ...(input.status === "executed" ? { executedAt: now } : {}),
  };
}
