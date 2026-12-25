// Plan 079 Task 6: opaque, one-use channel controls. Core owns decision validation and CAS;
// this record only binds a short-lived transport token to that core decision.
import { createHash, randomBytes } from "node:crypto";
import type { OwnershipScope } from "@arnilo/prism";
import type { CheckpointStore } from "./checkpoint-contract.js";
import type { AgentIdentity } from "./identity.js";
import { CHANNEL_JOURNAL_NAMESPACES, scopeOf, scopeTag } from "./state.js";
import type { ChannelApprovalOutcome } from "./types.js";

const TOKEN_BYTES = 32;

/** The outcomes one token may carry: a card with Allow and Deny shares one token, so one click decides. */
type TokenOutcome = ChannelApprovalOutcome | "any";

/** One person who may answer a card: the parts of an identity a click is matched on. */
export interface ApproverRef {
  readonly tenantId: string;
  readonly accountId?: string;
  readonly kind: string;
  readonly id: string;
}

/**
 * A card for named approvers. The record's own route and principal fields are the requester's; this adds who may
 * answer, where, and what it takes to authorize the requester again.
 */
export interface DesignatedApproval {
  readonly approvers: readonly ApproverRef[];
  readonly destination: { readonly externalConversationId: string; readonly threadId?: string };
  readonly origin: {
    readonly ownership: OwnershipScope;
    readonly eventId: string;
    readonly claims?: Readonly<Record<string, unknown>>;
  };
}

export interface ChannelApprovalRecord {
  readonly connectionId: string;
  readonly externalConversationId: string;
  readonly externalActorId: string;
  readonly threadId?: string;
  readonly principalKind: string;
  readonly principalId: string;
  readonly grantRevision: string;
  readonly agentAlias?: string;
  readonly definitionRevision?: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly approvalId: string;
  readonly expectedVersion?: number;
  /** Every decision this token answers; absent on records written before cards covered a whole round. */
  readonly approvalIds?: readonly string[];
  readonly designated?: DesignatedApproval;
  /** Every call on the card was held, so its allow only checks again. */
  readonly held?: true;
  readonly outcome: TokenOutcome;
  readonly state: "pending" | "consumed";
  /** Who answered, and what; set when the token is used for a decision. */
  readonly decidedBy?: ApproverRef;
  readonly decision?: ChannelApprovalOutcome;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly consumedAt?: string;
}

interface ApprovalTarget {
  readonly ownership: OwnershipScope;
  readonly identity: AgentIdentity;
  readonly connectionId: string;
  readonly externalConversationId: string;
  readonly externalActorId: string;
  readonly threadId?: string;
  readonly grantRevision: string;
  readonly agentAlias?: string;
  readonly definitionRevision?: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly approvalId: string;
  readonly expectedVersion?: number;
  readonly approvalIds?: readonly string[];
  readonly designated?: DesignatedApproval;
  /** Every call on the card was held, so its allow only checks again. */
  readonly held?: true;
  readonly outcome: TokenOutcome;
}

interface StoredApproval {
  readonly version: number;
  readonly record: ChannelApprovalRecord;
}

export interface ChannelApprovalStore {
  create(
    input: ApprovalTarget & { readonly ttlMs: number; readonly now?: string },
  ): Promise<{ readonly token: string; readonly record: ChannelApprovalRecord }>;
  load(input: {
    readonly ownership: OwnershipScope;
    readonly connectionId: string;
    readonly token: string;
  }): Promise<StoredApproval | null>;
  consume(input: {
    readonly ownership: OwnershipScope;
    readonly connectionId: string;
    readonly token: string;
    readonly expectedVersion: number;
    readonly now?: string;
    /** Retire an expired token (an expired-approval re-issue); never used to act on a decision. */
    readonly acceptExpired?: boolean;
    readonly decidedBy?: ApproverRef;
    readonly decision?: ChannelApprovalOutcome;
  }): Promise<"consumed" | "invalid" | "expired" | "already_consumed">;
}

function hash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function controlKey(ownership: OwnershipScope, connectionId: string, tokenHash: string, prefix = "a1"): string {
  return [prefix, connectionId || "-", scopeTag(ownership), tokenHash.slice(0, 40)].join(":");
}

/**
 * Cards for named approvers live in no user's scope: the approver who clicks is not the requester, and the store is
 * asked with the clicker's token before it is known whose run it is.
 */
export const DESIGNATED_SCOPE: OwnershipScope = {};

export function approverRef(identity: AgentIdentity): ApproverRef {
  return {
    tenantId: identity.tenantId,
    ...(identity.accountId === undefined ? {} : { accountId: identity.accountId }),
    kind: identity.principal.kind,
    id: identity.principal.id,
  };
}

export function isApprover(designated: DesignatedApproval, identity: AgentIdentity): boolean {
  return designated.approvers.some(
    (ref) =>
      ref.tenantId === identity.tenantId &&
      ref.kind === identity.principal.kind &&
      ref.id === identity.principal.id &&
      (ref.accountId === undefined || ref.accountId === identity.accountId),
  );
}

function validDesignation(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const { approvers, destination, origin } = value as Partial<DesignatedApproval>;
  return (
    Array.isArray(approvers) &&
    approvers.every((ref) => typeof ref?.tenantId === "string" && typeof ref.kind === "string" && typeof ref.id === "string") &&
    typeof destination?.externalConversationId === "string" &&
    typeof origin?.eventId === "string" &&
    typeof origin.ownership === "object" &&
    origin.ownership !== null
  );
}

function asRecord(value: unknown): ChannelApprovalRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Partial<ChannelApprovalRecord>;
  if (
    typeof record.connectionId !== "string" ||
    typeof record.externalConversationId !== "string" ||
    typeof record.externalActorId !== "string" ||
    typeof record.principalKind !== "string" ||
    typeof record.principalId !== "string" ||
    typeof record.grantRevision !== "string" ||
    (record.agentAlias !== undefined && typeof record.agentAlias !== "string") ||
    (record.definitionRevision !== undefined && typeof record.definitionRevision !== "string") ||
    typeof record.sessionId !== "string" ||
    typeof record.runId !== "string" ||
    typeof record.approvalId !== "string" ||
    (record.expectedVersion !== undefined && (!Number.isSafeInteger(record.expectedVersion) || record.expectedVersion < 1)) ||
    (record.approvalIds !== undefined &&
      (!Array.isArray(record.approvalIds) || !record.approvalIds.every((id) => typeof id === "string"))) ||
    (record.designated !== undefined && !validDesignation(record.designated)) ||
    (record.outcome !== "allow_once" && record.outcome !== "reject_once" && record.outcome !== "any") ||
    (record.state !== "pending" && record.state !== "consumed") ||
    typeof record.expiresAt !== "string" ||
    !Number.isFinite(Date.parse(record.expiresAt))
  ) {
    return null;
  }
  return record as ChannelApprovalRecord;
}

export function createChannelApprovalStore(checkpoints: CheckpointStore): ChannelApprovalStore {
  return createControlStore(checkpoints, "a1", asRecord, (input: ApprovalTarget & { ttlMs: number; now?: string }, now) => {
    return {
      connectionId: input.connectionId,
      externalConversationId: input.externalConversationId,
      externalActorId: input.externalActorId,
      ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
      principalKind: input.identity.principal.kind,
      principalId: input.identity.principal.id,
      grantRevision: input.grantRevision,
      agentAlias: input.agentAlias ?? "default",
      definitionRevision: input.definitionRevision ?? "1",
      sessionId: input.sessionId,
      runId: input.runId,
      approvalId: input.approvalId,
      ...(input.approvalIds === undefined ? {} : { approvalIds: input.approvalIds }),
      ...(input.designated === undefined ? {} : { designated: input.designated }),
      ...(input.held === undefined ? {} : { held: input.held }),
      expectedVersion: input.expectedVersion ?? 1,
      outcome: input.outcome,
      state: "pending",
      createdAt: now,
      expiresAt: new Date(Date.parse(now) + input.ttlMs).toISOString(),
    };
  });
}

/** What an approval record has and a `HostUi` question does not. */
type DecisionField =
  | "sessionId"
  | "runId"
  | "approvalId"
  | "approvalIds"
  | "designated"
  | "held"
  | "outcome"
  | "expectedVersion"
  | "decidedBy"
  | "decision";

export interface ChannelUiRequestRecord extends Omit<ChannelApprovalRecord, DecisionField> {
  readonly requestId: string;
  readonly valueKind: "confirm" | "select" | "input";
}

type UiTarget = Omit<ApprovalTarget, DecisionField> & {
  readonly requestId: string;
  readonly valueKind: ChannelUiRequestRecord["valueKind"];
  readonly ttlMs: number;
  readonly now?: string;
};

function asUiRecord(value: unknown): ChannelUiRequestRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const r = value as Partial<ChannelUiRequestRecord>;
  if (
    typeof r.connectionId !== "string" ||
    typeof r.externalConversationId !== "string" ||
    typeof r.externalActorId !== "string" ||
    (r.threadId !== undefined && typeof r.threadId !== "string") ||
    typeof r.principalKind !== "string" ||
    typeof r.principalId !== "string" ||
    typeof r.grantRevision !== "string" ||
    typeof r.requestId !== "string" ||
    !["confirm", "select", "input"].includes(r.valueKind ?? "") ||
    (r.state !== "pending" && r.state !== "consumed") ||
    typeof r.expiresAt !== "string" ||
    !Number.isFinite(Date.parse(r.expiresAt))
  )
    return null;
  return r as ChannelUiRequestRecord;
}

export function createChannelUiRequestStore(checkpoints: CheckpointStore) {
  return createControlStore(
    checkpoints,
    "u1",
    asUiRecord,
    (input: UiTarget, now): ChannelUiRequestRecord => ({
      connectionId: input.connectionId,
      externalConversationId: input.externalConversationId,
      externalActorId: input.externalActorId,
      ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
      principalKind: input.identity.principal.kind,
      principalId: input.identity.principal.id,
      grantRevision: input.grantRevision,
      requestId: input.requestId,
      valueKind: input.valueKind,
      state: "pending",
      createdAt: now,
      expiresAt: new Date(Date.parse(now) + input.ttlMs).toISOString(),
    }),
  );
}

function createControlStore<
  T extends ChannelApprovalRecord | ChannelUiRequestRecord,
  I extends { ownership: OwnershipScope; connectionId: string; ttlMs: number; now?: string },
>(checkpoints: CheckpointStore, prefix: string, parse: (value: unknown) => T | null, build: (input: I, now: string) => T) {
  async function load(input: { readonly ownership: OwnershipScope; readonly connectionId: string; readonly token: string }) {
    const stored = await checkpoints.loadCheckpoint({
      namespace: CHANNEL_JOURNAL_NAMESPACES.control,
      key: controlKey(input.ownership, input.connectionId, hash(input.token), prefix),
      ...scopeOf(input.ownership),
    });
    if (stored === null) return null;
    const record = parse(stored.value);
    return record === null || record.connectionId !== input.connectionId ? null : { version: stored.version, record };
  }

  return {
    async create(input: I) {
      const now = input.now ?? new Date().toISOString();
      const token = randomBytes(TOKEN_BYTES).toString("base64url");
      const record = build(input, now);
      await checkpoints.saveCheckpoint({
        namespace: CHANNEL_JOURNAL_NAMESPACES.control,
        key: controlKey(input.ownership, input.connectionId, hash(token), prefix),
        ...scopeOf(input.ownership),
        category: "channel-control",
        expectedVersion: 0,
        version: 1,
        value: record,
      });
      return { token, record };
    },

    load,

    async consume(input: {
      ownership: OwnershipScope;
      connectionId: string;
      token: string;
      expectedVersion: number;
      now?: string;
      acceptExpired?: boolean;
      decidedBy?: ApproverRef;
      decision?: ChannelApprovalOutcome;
    }): Promise<"consumed" | "invalid" | "expired" | "already_consumed"> {
      const found = await load(input);
      if (found === null || found.version !== input.expectedVersion) return "invalid";
      if (found.record.state === "consumed") return "already_consumed";
      const now = input.now ?? new Date().toISOString();
      if (input.acceptExpired !== true && Date.parse(found.record.expiresAt) <= Date.parse(now)) return "expired";
      try {
        await checkpoints.saveCheckpoint({
          namespace: CHANNEL_JOURNAL_NAMESPACES.control,
          key: controlKey(input.ownership, input.connectionId, hash(input.token), prefix),
          ...scopeOf(input.ownership),
          category: "channel-control",
          expectedVersion: found.version,
          version: found.version + 1,
          value: {
            ...found.record,
            state: "consumed",
            consumedAt: now,
            ...(input.decidedBy === undefined ? {} : { decidedBy: input.decidedBy, decision: input.decision }),
          },
        });
        return "consumed";
      } catch (error) {
        if (error instanceof Error && error.name === "CheckpointConflictError") return "already_consumed";
        throw error;
      }
    },
  };
}
