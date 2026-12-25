import type { AgentEvent, Principal } from "@arnilo/prism";
import { callKey, forgetSession, remember } from "./bounded-map.js";
import { errorCode, failureClass } from "./failures.js";
import type { WorkDraft, WorkProvider } from "./types.js";
import type { WriteToolBinding } from "./write-tool.js";

/**
 * How a connector write call ended.
 *
 * - `executed`: the provider accepted it.
 * - `duplicate`: the draft was already run by another call; nothing was sent.
 * - `pending_approval`: the approval service has not approved the draft yet; nothing was sent.
 * - `denied`: the approval ask was answered no, or another package or a run setting denied the asked call.
 * - `refused`: input checks, the recipient policy, the approval gate or the kernel stopped it before sending.
 * - `failed`: the send was tried and is known to have failed.
 * - `unknown`: the send was tried, or was still running when the call ended, and its outcome is not known.
 * - `dry_run`: rendered only.
 */
export type WorkMutationAuditStatus =
  | "executed"
  | "duplicate"
  | "pending_approval"
  | "denied"
  | "refused"
  | "failed"
  | "unknown"
  | "dry_run";

/** The host-verified identity a connector acts for, without its scopes or dates. */
export interface WorkMutationAuditIdentity {
  readonly tenantId: string;
  readonly accountId?: string;
  readonly userId?: string;
  readonly principalId: string;
}

/**
 * The audit record of one connector write call: the data of the `work.mutation` package event and,
 * without `decision`, the result's `metadata.workMutation`. It holds identifiers and digests, never a
 * subject, a body or file bytes.
 */
export interface WorkMutationAuditRecord {
  readonly tool: string;
  readonly toolCallId: string;
  readonly op: string;
  readonly provider: WorkProvider;
  readonly identity: WorkMutationAuditIdentity;
  readonly status: WorkMutationAuditStatus;
  readonly draftId?: string;
  readonly revision?: number;
  readonly payloadDigest?: string;
  /** Addresses and share domains, when the write names any. */
  readonly recipients?: readonly string[];
  readonly approval?: { readonly via: "kernel" | "service"; readonly toolCallId?: string; readonly approvedAt?: string };
  /**
   * The answer to the call's ask, with the principal the kernel recorded for it. Absent when no ask was
   * answered for this call: a decision for the whole run, or `approvals: "deny"`, emits none.
   */
  readonly decision?: {
    readonly via: "inline" | "resume";
    readonly outcome: "allow" | "deny";
    readonly principal?: { readonly kind: string; readonly id: string };
  };
  readonly resourceId?: string;
  readonly failureCode?: string;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** The audit record of a call while it runs. */
export interface MutationTrace {
  readonly record: Mutable<WorkMutationAuditRecord>;
  /** The package asked for approval of this call. */
  asked: boolean;
  /** The adapter was called: from here on an unclassified error means an unknown outcome, unless it says nothing was sent. */
  dispatched: boolean;
  /** The adapter returned: the provider accepted the write. */
  sent: boolean;
}

export function createTrace({ spec, adapter }: WriteToolBinding, toolCallId: string): MutationTrace {
  const { tenantId, accountId, userId, principal } = adapter.identity;
  const identity: WorkMutationAuditIdentity = {
    tenantId,
    ...(accountId === undefined ? {} : { accountId }),
    ...(userId === undefined ? {} : { userId }),
    principalId: principal.id,
  };
  return {
    record: { tool: spec.name, toolCallId, op: spec.op, provider: adapter.provider, identity, status: "unknown" },
    asked: false,
    dispatched: false,
    sent: false,
  };
}

/** Record what a call would send: digest and recipients. */
export function traceContent(
  trace: MutationTrace,
  content: { readonly payloadDigest: string; readonly recipients?: readonly string[] },
): void {
  trace.record.payloadDigest = content.payloadDigest;
  if (content.recipients?.length) trace.record.recipients = [...content.recipients];
  else delete trace.record.recipients;
}

/** Record the draft a call runs. */
export function traceDraft(trace: MutationTrace, draft: WorkDraft): void {
  trace.record.draftId = draft.draftId;
  trace.record.revision = draft.revision;
  traceContent(trace, draft);
}

/** Record an error by what is known to have left: nothing (`refused`), a failed send, or an unknown outcome. */
export function traceFailure(trace: MutationTrace, error: unknown): void {
  trace.record.failureCode = errorCode(error);
  if (!trace.dispatched) trace.record.status = "refused";
  else trace.record.status = !trace.sent && failureClass(error) ? "failed" : "unknown";
}

type ToolCompleted = Extract<AgentEvent, { readonly type: "tool.completed" }>;
type DecisionResolved = Extract<AgentEvent, { readonly type: "decision.resolved" }>;
type Decision = NonNullable<WorkMutationAuditRecord["decision"]>;

/** Collects the audit record of each connector write call until the call settles. */
export interface MutationRecorder {
  open(sessionId: string, trace: MutationTrace): void;
  find(sessionId: string, toolCallId: string): MutationTrace | undefined;
  /** Remember the answers to asks; each belongs to a call that settles later in the same process. */
  decided(event: DecisionResolved): void;
  /** Whether the call runs again after a suspension: its ask was answered with the resume. */
  resumed(sessionId: string, toolCallId: string): boolean;
  /** The settled call's record, or undefined for a tool that is not a connector write. Forgets the call. */
  settle(event: ToolCompleted): WorkMutationAuditRecord | undefined;
  closeSession(sessionId: string): void;
}

export function createMutationRecorder(tools: ReadonlyMap<string, WriteToolBinding>): MutationRecorder {
  const traces = new Map<string, MutationTrace>();
  const decisions = new Map<string, Decision>();
  return {
    open(sessionId, trace) {
      remember(traces, callKey(sessionId, trace.record.toolCallId), trace);
    },
    find(sessionId, toolCallId) {
      return traces.get(callKey(sessionId, toolCallId));
    },
    decided(event) {
      const principal = event.principal && principalRef(event.principal);
      for (const { toolCallId, outcome } of event.decisions) {
        remember(decisions, callKey(event.sessionId, toolCallId), { via: event.via, outcome, ...(principal ? { principal } : {}) });
      }
    },
    resumed: (sessionId, toolCallId) => decisions.get(callKey(sessionId, toolCallId))?.via === "resume",
    settle(event) {
      const toolCallId = event.toolCallId ?? event.result.toolCallId;
      const key = callKey(event.sessionId, toolCallId);
      const decision = decisions.get(key);
      const known = traces.get(key);
      decisions.delete(key);
      traces.delete(key);
      const binding = tools.get(event.name ?? event.result.name);
      if (!binding) return undefined;
      // No trace: the call was rejected on resume in a new process, or blocked before it reached the tool.
      const trace = known ?? createTrace(binding, toolCallId);
      return { ...trace.record, ...settledOutcome(trace, event, decision), ...(decision ? { decision } : {}) };
    },
    closeSession(sessionId) {
      forgetSession(traces, sessionId);
      forgetSession(decisions, sessionId);
    },
  };
}

function principalRef({ kind, id }: Principal): { readonly kind: string; readonly id: string } {
  return { kind, id };
}

/** The status and failure code of a settled call: the tool's own, unless the kernel stopped or ended the call. */
function settledOutcome(
  trace: MutationTrace,
  event: ToolCompleted,
  decision: Decision | undefined,
): Pick<WorkMutationAuditRecord, "status" | "failureCode"> {
  const { status, failureCode } = trace.record;
  if (status !== "unknown" || failureCode !== undefined) return { status, ...(failureCode === undefined ? {} : { failureCode }) };
  const raw = event.error?.code ?? event.result.error?.code;
  const code = raw === undefined ? undefined : String(raw);
  if (event.status !== "blocked") return { status, ...(code === undefined ? {} : { failureCode: code }) };
  const declined = decision?.outcome === "deny" || code === "approval_rejected" || (trace.asked && code === "hook_denied");
  return { status: declined ? "denied" : "refused", failureCode: code ?? event.reason ?? "blocked" };
}
