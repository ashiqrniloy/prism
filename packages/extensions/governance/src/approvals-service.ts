/**
 * Quorum approvals: a call whose policy result carries `approval` stays held until enough verified people
 * approve exactly its arguments (plan 271 Task 7). The quorum itself is the approval store's; this module
 * joins the store to the `tool.call` gate and gives hosts the `governance.approvals` service.
 *
 * The gate runs several times for one call (a rewrite's second round, every check after a resume), so it
 * only looks up. The approval is spent in `tool.execute`, right before the tool runs. The exception is a
 * tool an external agent runs itself: Prism never executes it, so its approval is spent at the gate.
 */
import {
  type HookContext,
  type JsonObject,
  type PackageAPI,
  type Principal,
  type ToolCallDecision,
  type ToolExecuteHookPayload,
  type ToolResult,
  toolEffectArgumentsHash,
} from "@arnilo/prism";
import type { GovernanceConfig } from "./config.js";
import { identityFromActor, toolCallRef } from "./hooks.js";
import { type AgentIdentity, assertIdentityActive, type IdentityVerifier } from "./identity/index.js";
import { identityDenialReason } from "./identity-hooks.js";
import {
  APPROVAL_HARD_LIMITS,
  type ApprovalAuthority,
  type ApprovalDecisionValue,
  type ApprovalQuery,
  type ApprovalRecord,
  type ApprovalStore,
  type ApprovalSubject,
  countApprovers,
  createMemoryApprovalStore,
  isRequester,
  normalizeRequirements,
} from "./policy/approvals.js";
import { DEFAULT_POLICY_LIMITS, type PolicyApproval, PolicyError } from "./policy/index.js";

/** Service of the decisions people make on held calls. Present only when a policy can ask for a quorum. */
export const APPROVALS_SERVICE = "governance.approvals";
/** Service a host must provide when a policy can ask for a quorum: who holds which approver role. */
export const APPROVAL_AUTHORITY_SERVICE = "governance.approval-authority";
/** Optional service: a durable `ApprovalStore`. Without it, requests live in memory. */
export const APPROVAL_STORE_SERVICE = "governance.approval-store";
/** Package event, sent when a vote or a revocation settles a request. */
export const APPROVAL_SETTLED_EVENT = "governance.approval.settled";

/** How long a request stays open when the policy sets no `expiresInMs`: 24 hours. */
const DEFAULT_APPROVAL_EXPIRY_MS = 24 * 60 * 60 * 1000;
/** Store pages read for one lookup, so a store with a broken cursor cannot loop. */
const MAX_APPROVAL_PAGES = 100;
const APPROVAL_PAGE_SIZE = 500;
/** Roles named in one hold reason. */
const MAX_NAMED_ROLES = 5;
/** `lastActionRef` of a request governance replaced itself, which is not a person's revocation. */
const SUPERSEDED = "governance:superseded";
/** Starts the `lastActionRef` of a request a person revoked; `<kind>:<id>` follows. */
const REVOKED_BY = "revoked_by:";

/**
 * How a person proves who they are. Only `metadata` reaches the configured `IdentityVerifier`, which must
 * establish the identity from it alone (a bearer token). A caller cannot name a principal.
 */
export interface GovernanceApproverInput {
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface GovernanceApprovalDecideInput {
  readonly tenantId: string;
  readonly requestId: string;
  readonly approver: GovernanceApproverInput;
  /** The required role this vote counts for. The approval authority must give it to the approver. */
  readonly role: string;
  /** One `reject` settles the request; `approve` settles it when every quorum is met. */
  readonly decision: ApprovalDecisionValue;
  readonly reason?: string;
  readonly signal?: AbortSignal;
}

export interface GovernanceApprovalRevokeInput {
  readonly tenantId: string;
  readonly requestId: string;
  readonly approver: GovernanceApproverInput;
  readonly reason?: string;
  readonly signal?: AbortSignal;
}

/**
 * The `governance.approvals` service. `subject.callId` of a record is the pending decision's `toolCallId`,
 * and `action.digest` is its `scope.argumentsHash`. The caller authorizes who may list requests.
 */
export interface GovernanceApprovalsService {
  /** Requests that can still be decided, oldest first. */
  pending(query: {
    readonly tenantId: string;
    readonly sessionId?: string;
    readonly signal?: AbortSignal;
  }): Promise<readonly ApprovalRecord[]>;
  /** Records one verified vote and returns the request. Rejects when the approver may not vote. */
  decide(input: GovernanceApprovalDecideInput): Promise<ApprovalRecord>;
  /**
   * Withdraws a request that has not been used, approved or not; the call is then denied. Only the
   * requester, or someone the approval authority gives one of the required roles, may do so.
   */
  revoke(input: GovernanceApprovalRevokeInput): Promise<ApprovalRecord>;
}

interface HeldCall {
  readonly name: string;
  readonly args: JsonObject;
  readonly callId: string;
  readonly runId: string;
  readonly origin?: { readonly executedBy?: string };
}

/** Appends the ledger record that closes a call's approval. */
type CloseApproval = (
  callId: string,
  outcome: "allow" | "deny",
  reason: string,
  actor: AgentIdentity,
  evidenceRefs: readonly string[],
  resolvedBy?: Principal,
) => Promise<void>;

/** The evidence ref of the exact arguments a decision was about. */
export function argumentsRef(args: JsonObject): string {
  return `args_sha256:${toolEffectArgumentsHash(args)}`;
}

const isExpired = (record: ApprovalRecord): boolean => Date.now() > Date.parse(record.expiresAt);
const isOpen = (record: ApprovalRecord): boolean => (record.status === "pending" || record.status === "approved") && !isExpired(record);

/** The digest, votes, revoker, and request id behind a closing record. Later approvers are cut at the ledger's ref limit. */
function closingRefs(record: ApprovalRecord, callRef: string): readonly string[] {
  return [
    callRef,
    `args_sha256:${record.action.digest}`,
    `approval:${record.id}`,
    ...(record.status === "revoked" && record.lastActionRef?.startsWith(REVOKED_BY) ? [record.lastActionRef] : []),
    ...record.decisions.map(
      ({ actor, decision }) => `${decision === "approve" ? "approver" : "rejected_by"}:${actor.principalKind}:${actor.principalId}`,
    ),
  ].slice(0, DEFAULT_POLICY_LIMITS.maxEvidenceRefs);
}

/** `waiting for approval by lead (1 of 2)`. */
function waitingFor(record: ApprovalRecord): string {
  const roles = record.requirements.map(({ role, quorum }) => `${role} (${countApprovers(record.decisions, role)} of ${quorum})`);
  const more = roles.length - MAX_NAMED_ROLES;
  return `waiting for approval by ${roles.slice(0, MAX_NAMED_ROLES).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** Joins the approval store to one agent's calls. */
export function createQuorumApprovals(options: {
  readonly prism: PackageAPI<GovernanceConfig>;
  readonly verifier: IdentityVerifier;
  readonly authority: ApprovalAuthority;
  /** The session's verified identity, while it is active. */
  readonly verifiedFor: (context: HookContext) => AgentIdentity | undefined;
  readonly close: CloseApproval;
}) {
  const { prism, verifier, authority, verifiedFor, close } = options;

  let resolvedStore: ApprovalStore | undefined;
  // Resolved at first use: a store package may be set up after this one.
  const store = (): ApprovalStore =>
    (resolvedStore ??= prism.services.consume<ApprovalStore>(APPROVAL_STORE_SERVICE) ?? createMemoryApprovalStore({ authority }));

  /** Calls the gate let through, by call ref, until `tool.execute` spends their approval. */
  const released = new Map<string, { readonly record: ApprovalRecord; readonly requester: AgentIdentity }>();
  /**
   * An external agent's own call, replayed after a resume: Prism spends the approval and then finds no such
   * tool. The agent asks again for the same call, and the spent approval kept here lets that one ask through.
   */
  const replayed = new Map<string, ApprovalRecord>();
  /** Calls this process opened a request for, by call ref, until the request is used or withdrawn. */
  const opened = new Set<string>();
  /** Refused requests whose close is in the ledger. An external agent may ask for a refused call again and again. */
  const closed = new Set<string>();

  const failure = (name: string, error: unknown): string => {
    const code = error instanceof PolicyError ? ` (${error.code})` : "";
    prism.status.note("warn", `governance approval check failed: ${error instanceof Error ? error.message : String(error)}`);
    return `${name} denied: the approval check failed${code}`;
  };

  const list = async (query: ApprovalQuery): Promise<readonly ApprovalRecord[]> => {
    const records: ApprovalRecord[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_APPROVAL_PAGES; page += 1) {
      const result = await store().query({ ...query, limit: APPROVAL_PAGE_SIZE, cursor });
      records.push(...result.items);
      if (!result.nextCursor) return records;
      cursor = result.nextCursor;
    }
    throw new PolicyError(`approval store has more than ${MAX_APPROVAL_PAGES} pages for one query`, "ERR_PRISM_POLICY_BOUNDS");
  };

  /** Every request about one call, newest first. Filtered here too: a store may not know the filters. */
  const requestsFor = async (tenantId: string, subject: ApprovalSubject, signal?: AbortSignal): Promise<readonly ApprovalRecord[]> =>
    (await list({ tenantId, ...subject, order: "desc", signal })).filter(
      (record) =>
        record.tenantId === tenantId &&
        record.subject?.sessionId === subject.sessionId &&
        record.subject.runId === subject.runId &&
        record.subject.callId === subject.callId,
    );

  const isSuperseded = (record: ApprovalRecord): boolean => record.status === "revoked" && record.lastActionRef === SUPERSEDED;

  /** Best effort: a request that stays open matches no call and expires. */
  const supersede = async (records: readonly ApprovalRecord[], authorizedBy: AgentIdentity): Promise<void> => {
    for (const { tenantId, id: requestId, revision: expectedRevision } of records) {
      try {
        await store().revoke({ tenantId, requestId, expectedRevision, authorizedBy, auditRef: SUPERSEDED });
      } catch {
        // Decided, revoked, or expired meanwhile.
      }
    }
  };

  /** Uses the approval up and records it. Returns why the call may not run, or `undefined` when it may. */
  const spend = async (
    record: ApprovalRecord,
    requester: AgentIdentity,
    call: { readonly name: string; readonly args: JsonObject; readonly callId: string },
    context: HookContext,
  ): Promise<string | undefined> => {
    try {
      const authorizedBy = verifiedFor(context);
      if (!authorizedBy) return `${call.name} denied: identity is no longer active`;
      const consumed = await store().consume({
        tenantId: record.tenantId,
        requestId: record.id,
        expectedRevision: record.revision,
        // From the arguments that run now; the store refuses a digest other than the approved one.
        action: { kind: `tool:${call.name}`, digest: toolEffectArgumentsHash(call.args) },
        authorizedBy,
        auditRef: `approval:${record.id}`,
        signal: context.signal,
      });
      await close(
        call.callId,
        "allow",
        "approval quorum met",
        requester,
        closingRefs(consumed, toolCallRef(context.sessionId, call.callId)),
      );
      return undefined;
    } catch (error) {
      return failure(call.name, error);
    }
  };

  /** A call that ran without its request, because its last arguments needed no quorum: nobody is asked any more. */
  const withdraw = async (context: HookContext, runId: string, callId: string): Promise<void> => {
    if (!opened.delete(toolCallRef(context.sessionId, callId))) return;
    const authorizedBy = verifiedFor(context);
    if (!authorizedBy) return;
    const records = await requestsFor(authorizedBy.tenantId, { sessionId: context.sessionId, runId, callId });
    await supersede(records.filter(isOpen), authorizedBy);
  };

  /**
   * A call that will not run: withdraws what is still open, so nobody is asked about it any more, and
   * records the close, once per request. Nothing to do when the call had no request, or its approval was
   * already used.
   */
  const settleBlocked = async (
    context: HookContext,
    runId: string,
    callId: string,
    reason: string,
    resolvedBy?: Principal,
  ): Promise<void> => {
    released.delete(toolCallRef(context.sessionId, callId));
    opened.delete(toolCallRef(context.sessionId, callId));
    const authorizedBy = verifiedFor(context);
    if (!authorizedBy) return;
    const records = (await requestsFor(authorizedBy.tenantId, { sessionId: context.sessionId, runId, callId })).filter(
      (record) => !isSuperseded(record),
    );
    const open = records.filter(isOpen);
    const record = open[0] ?? records[0];
    if (!record || (open.length === 0 && records.some(({ status }) => status === "consumed"))) return;
    await supersede(open, authorizedBy);
    if (closed.has(record.id)) return;
    const refs = closingRefs(record, toolCallRef(context.sessionId, callId));
    await close(callId, "deny", reason, identityFromActor(record.requester), refs, resolvedBy);
    closed.add(record.id);
  };

  /** The `tool.call` answer for a call that needs `approval`: hold, deny, or nothing when it may run. */
  const check = async (
    call: HeldCall,
    approval: PolicyApproval,
    reason: string,
    identity: AgentIdentity,
    context: HookContext,
  ): Promise<ToolCallDecision | undefined> => {
    const subject: ApprovalSubject = { sessionId: context.sessionId, runId: call.runId, callId: call.callId };
    const ref = toolCallRef(subject.sessionId, subject.callId);
    const digest = toolEffectArgumentsHash(call.args);
    const kind = `tool:${call.name}`;
    const external = call.origin?.executedBy === "external";
    released.delete(ref);

    const requirements = normalizeRequirements(approval.requirements);
    const separateFromRequester = approval.separateFromRequester ?? true;
    const delegationMaxDepth = approval.delegationMaxDepth ?? 0;
    const roles = (of: ApprovalRecord["requirements"]) => JSON.stringify(of.map(({ role, quorum }) => [role, quorum]).sort());
    /** The request asked for what the policy asks for now, so its votes still count. */
    const isCurrent = (record: ApprovalRecord): boolean =>
      record.policyRevision === authority.policyRevision &&
      record.separateFromRequester === separateFromRequester &&
      record.delegationMaxDepth === delegationMaxDepth &&
      roles(record.requirements) === roles(requirements);

    const spent = external ? replayed.get(ref) : undefined;
    if (spent && spent.subject?.runId === call.runId && spent.action.kind === kind && spent.action.digest === digest && isCurrent(spent)) {
      replayed.delete(ref);
      return undefined;
    }

    const history = await requestsFor(identity.tenantId, subject, context.signal);
    const records = history.filter((record) => !isSuperseded(record));
    const same = records.filter(({ action }) => action.kind === kind && action.digest === digest);
    const refused = same.find(({ status }) => status === "rejected" || status === "revoked");
    if (refused) return { deny: `${call.name} denied: approval ${refused.status}` };

    const open = async (): Promise<ApprovalRecord> => {
      // Whoever the call was first held for stays the requester, also when another principal resumes the run.
      const first = history.at(-1);
      const created = await store().create({
        tenantId: identity.tenantId,
        requester: first ? identityFromActor(first.requester) : identity,
        subject,
        action: { kind, digest },
        requirements,
        separateFromRequester,
        delegationMaxDepth,
        expiresAt: new Date(Date.now() + (approval.expiresInMs ?? DEFAULT_APPROVAL_EXPIRY_MS)).toISOString(),
        signal: context.signal,
      });
      if (created.subject?.callId !== subject.callId || !isCurrent(created)) {
        // It would never be found again, and every check would open another one.
        throw new PolicyError(
          "the approval store must keep the request's subject, and use the same authority",
          "ERR_PRISM_POLICY_VALIDATION",
        );
      }
      opened.add(ref);
      return created;
    };

    const current = same.find((record) => (record.status === "pending" || record.status === "approved") && isCurrent(record));
    if (current && isExpired(current)) return { deny: `${call.name} denied: approval expired` };
    if (!current && !external && records.some(({ status }) => status === "approved") && same.length === 0) {
      return {
        deny: `ERR_PRISM_POLICY_DIGEST_MISMATCH: ${call.name} was approved with other arguments (a secret redacted while the call waited also changes them)`,
      };
    }
    // The requester stays the requester, so nobody else may choose the arguments: they could then approve their own.
    const requested = history.at(-1);
    if (
      separateFromRequester &&
      requested &&
      !isRequester(requested, identity) &&
      !history.some(({ action }) => action.kind === kind && action.digest === digest)
    ) {
      return { deny: `${call.name} denied: only the requester may change the arguments of a call that waits for approval` };
    }
    // An external agent asks again with its original arguments, which another package then rewrites: the
    // first gate round must not withdraw the request that belongs to the rewritten call.
    await supersede(
      records.filter((record) => record !== current && isOpen(record) && (!external || record.action.digest === digest)),
      identity,
    );
    if (current?.status === "approved") {
      const requester = identityFromActor(current.requester);
      if (external) {
        const refusal = await spend(current, requester, call, context);
        return refusal ? { deny: refusal } : undefined;
      }
      released.set(ref, { record: current, requester });
      return undefined;
    }
    const request = current ?? (await open());
    return { hold: `${reason}: ${waitingFor(request)}` };
  };

  const verifyApprover = async (input: GovernanceApproverInput, tenantId: string): Promise<AgentIdentity> => {
    try {
      // `metadata` only. A verifier that trusts a session's principal must never see one a caller made up.
      const identity = await verifier.verify({ metadata: { ...input.metadata } });
      assertIdentityActive(identity, { expectedTenantId: tenantId });
      return identity;
    } catch (error) {
      throw new PolicyError(`approver ${identityDenialReason(error)}`, "ERR_PRISM_POLICY_AUTHORITY");
    }
  };

  /** Whether the authority gives the person one of the request's roles now, through a delegation the request accepts. */
  const holdsRequiredRole = async (identity: AgentIdentity, record: ApprovalRecord): Promise<boolean> =>
    (await authority.resolveRoles(identity, record)).some(
      ({ role, expiresAt, delegatedFrom }) =>
        record.requirements.some((requirement) => requirement.role === role) &&
        (expiresAt === undefined || Date.parse(expiresAt) >= Date.now()) &&
        (delegatedFrom?.length ?? 0) <= record.delegationMaxDepth,
    );

  /** Applies one change to the newest revision. Another person's vote in between means trying again. */
  const change = async (
    input: { readonly tenantId: string; readonly requestId: string; readonly signal?: AbortSignal },
    apply: (current: ApprovalRecord) => Promise<ApprovalRecord>,
  ): Promise<ApprovalRecord> => {
    const read = () => store().get({ tenantId: input.tenantId, requestId: input.requestId, signal: input.signal });
    const attempt = async (left: number): Promise<{ readonly before: ApprovalRecord; readonly after: ApprovalRecord }> => {
      const before = await read();
      if (!before?.subject) throw new PolicyError("approval request not found", "ERR_PRISM_POLICY_OWNERSHIP");
      try {
        return { before, after: await apply(before) };
      } catch (error) {
        if (left <= 0 || (await read())?.revision === before.revision) throw error;
        return attempt(left - 1);
      }
    };
    // Every retry means another vote landed, and a request holds at most this many.
    const { before, after } = await attempt(APPROVAL_HARD_LIMITS.maxDecisions);
    if (after.status !== before.status) {
      const { sessionId, runId, callId } = before.subject as ApprovalSubject;
      prism.events.emit(APPROVAL_SETTLED_EVENT, { requestId: after.id, toolCallId: callId, sessionId, runId, status: after.status });
    }
    return after;
  };

  const service: GovernanceApprovalsService = {
    async pending({ tenantId, sessionId, signal }) {
      const records = await list({
        tenantId,
        status: "pending",
        order: "asc",
        sessionId,
        signal,
      });
      return records.filter(
        (record) =>
          record.tenantId === tenantId &&
          record.status === "pending" &&
          !isExpired(record) &&
          record.subject !== undefined &&
          (sessionId === undefined || record.subject.sessionId === sessionId),
      );
    },
    async decide({ approver, tenantId, requestId, role, decision, reason, signal }) {
      const actor = await verifyApprover(approver, tenantId);
      return change({ tenantId, requestId, signal }, (current) =>
        store().decide({
          tenantId,
          requestId,
          expectedRevision: current.revision,
          role,
          actor,
          decision,
          reason,
          auditRef: `approval:${requestId}`,
          signal,
        }),
      );
    },
    async revoke({ approver, tenantId, requestId, reason, signal }) {
      const authorizedBy = await verifyApprover(approver, tenantId);
      return change({ tenantId, requestId, signal }, async (current) => {
        if (!isRequester(current, authorizedBy) && !(await holdsRequiredRole(authorizedBy, current))) {
          throw new PolicyError("only the requester or a holder of a required role may revoke", "ERR_PRISM_POLICY_AUTHORITY");
        }
        return store().revoke({
          tenantId,
          requestId,
          expectedRevision: current.revision,
          authorizedBy,
          reason,
          auditRef: `${REVOKED_BY}${authorizedBy.principal.kind}:${authorizedBy.principal.id}`,
          signal,
        });
      });
    },
  };

  return {
    service,
    settleBlocked,
    withdraw,

    /** `check`, failing closed. An external agent's refused call never reaches `tool.completed`, so it is closed here. */
    async gate(
      call: HeldCall,
      approval: PolicyApproval,
      reason: string,
      identity: AgentIdentity,
      context: HookContext,
    ): Promise<ToolCallDecision | undefined> {
      try {
        const decision = await check(call, approval, reason, identity, context);
        if (typeof decision === "object" && "deny" in decision && call.origin?.executedBy === "external") {
          await settleBlocked(context, call.runId, call.callId, decision.deny);
        }
        return decision;
      } catch (error) {
        return { deny: failure(call.name, error) };
      }
    },

    /** The `tool.execute` wrapper: a released call spends its approval before it runs, or does not run. */
    async execute(
      call: ToolExecuteHookPayload,
      next: (call: ToolExecuteHookPayload) => Promise<ToolResult>,
      context: HookContext,
    ): Promise<ToolResult> {
      const ref = toolCallRef(context.sessionId, call.callId);
      const release = released.get(ref);
      if (!release) return next(call);
      released.delete(ref);
      const refusal = await spend(release.record, release.requester, call, context);
      if (refusal !== undefined) {
        // A call refused here has no `tool.completed` event to close it.
        await settleBlocked(context, call.runId, call.callId, refusal).catch((error) => failure(call.name, error));
        return { toolCallId: call.callId, name: call.name, error: { code: "hook_denied", message: refusal } };
      }
      const result = await next(call);
      // The kernel's answer for a tool Prism does not have. A tool of its own that failed has used the approval.
      if (result.error?.message === `Unknown tool: ${call.name}`) replayed.set(ref, release.record);
      else opened.delete(ref);
      return result;
    },
  };
}

export type QuorumApprovals = ReturnType<typeof createQuorumApprovals>;
