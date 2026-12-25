import {
  type AgentEvent,
  type Decision,
  type HostUiRequest,
  type HostUiRequestKind,
  type HostUiResponse,
  type JsonObject,
  type PendingDecision,
  pendingSuspensionOf,
  type RunStateBounds,
  type SessionEntry,
} from "@arnilo/prism";

/** The decisions a session's stored suspension waits on. */
export interface PendingSuspension {
  readonly runId: string;
  /** The suspended run state's version (the `run.suspended` event's `version`). */
  readonly version: number;
  readonly pending: readonly PendingDecision[];
}

/**
 * The suspension a session's branch waits on, read through the kernel's tip rule (`pendingSuspensionOf`).
 * A malformed entry or a suspension with no pending decision yields `undefined`, so it never resumes.
 * Pass the agent's run-state bounds (`runStateBounds(resolveCeilings(agent.config.ceilings))`) so a host
 * with raised ceilings reads its own suspensions.
 */
export function pendingFromSuspension(branch: readonly SessionEntry[], bounds?: RunStateBounds): PendingSuspension | undefined {
  try {
    const entry = pendingSuspensionOf(branch, bounds);
    const pending = entry?.interruption.pendingDecisions ?? [];
    if (!entry || pending.length === 0) return undefined;
    return { runId: entry.runId, version: entry.state.version ?? 0, pending };
  } catch {
    return undefined;
  }
}

/**
 * The decisions a live `run.suspended` event carries. An interruption without `pendingDecisions` but with a
 * tool call or tool name becomes one decision keyed by the run id. The list may be empty; each host decides
 * what an empty suspension means for it.
 */
export function pendingFromRunSuspended(event: Extract<AgentEvent, { readonly type: "run.suspended" }>): readonly PendingDecision[] {
  const interruption = event.interruption;
  if (interruption.pendingDecisions) return interruption.pendingDecisions;
  if (!interruption.toolCallId && !interruption.toolName) return [];
  return [
    {
      approvalId: event.runId,
      kind: interruption.kind === "elicitation" ? "elicitation" : "tool_approval",
      toolCallId: interruption.toolCallId,
      scope: interruption.toolName ? { toolName: interruption.toolName } : {},
      reason: interruption.reason,
    },
  ];
}

/**
 * Who holds a call, for a host to show (`"@acme/quorum, host"`), or `undefined` for a call nobody holds. No
 * decision releases a held call: word its allow as "check again", never as an approval.
 */
export function heldByLabel(pending: Pick<PendingDecision, "heldBy">): string | undefined {
  return pending.heldBy === undefined ? undefined : pending.heldBy.join(", ") || "another package";
}

export interface PendingRequestOptions {
  /** Ask an elicitation whose schema is one required string-enum property as a `select` (default `false`). */
  readonly selectEnum?: boolean;
}

/** The host-UI request for one pending decision; `property` is set when the answer is that property's value. */
export interface PendingRequest {
  readonly request: HostUiRequest;
  readonly property?: string;
}

/**
 * The host-UI request a pending decision becomes. An approval is a `confirm` titled after its tool, with the
 * reason as detail, or titled "Check ... again" when a package holds the call; an elicitation is an `input` whose detail is the JSON schema, or a `select` with
 * `selectEnum`.
 */
export function requestForPending(sessionId: string, pending: PendingDecision, options: PendingRequestOptions = {}): PendingRequest {
  const heldBy = heldByLabel(pending);
  if (heldBy !== undefined) {
    return {
      request: {
        kind: "confirm",
        sessionId,
        title: `Check ${pending.scope.toolName ?? "tool call"} again`,
        detail: `Held by ${heldBy}. Yes checks again and cannot release the call; no rejects it.\n${pending.reason}`,
      },
    };
  }
  if (pending.kind !== "elicitation") {
    return { request: { kind: "confirm", sessionId, title: `Approve ${pending.scope.toolName ?? "tool call"}`, detail: pending.reason } };
  }
  const schema = pending.elicitationSchema;
  if (options.selectEnum) {
    const property = singleEnumProperty(schema);
    if (property) {
      return {
        property: property.name,
        request: { kind: "select", sessionId, title: pending.reason, options: property.values.map((value) => ({ value })) },
      };
    }
  }
  return { request: { kind: "input", sessionId, title: pending.reason, ...(schema ? { detail: JSON.stringify(schema) } : {}) } };
}

function singleEnumProperty(schema: JsonObject | undefined): { name: string; values: string[] } | undefined {
  const required = schema?.required;
  const properties = schema?.properties;
  if (!Array.isArray(required) || required.length !== 1 || typeof required[0] !== "string") return undefined;
  if (!properties || typeof properties !== "object" || Array.isArray(properties) || Object.keys(properties).length !== 1) return undefined;
  const field = properties[required[0]];
  if (!field || typeof field !== "object" || Array.isArray(field) || !Array.isArray(field.enum) || field.enum.length === 0)
    return undefined;
  if (!field.enum.every((value) => typeof value === "string")) return undefined;
  return { name: required[0], values: field.enum as string[] };
}

export interface DecisionAnswerOptions {
  /** A dismissed elicitation stays pending (`"pending"`, the default) or is rejected (`"reject"`). A dismissed approval is always rejected. */
  readonly onDismiss?: "pending" | "reject";
  /** From `requestForPending`: the elicitation answer is this property's value, not a JSON object. */
  readonly property?: string;
  /** The rejection reason recorded for a dismissed decision. */
  readonly dismissReason?: string;
}

/**
 * Maps a host-UI answer to a `Decision`, or `undefined` to leave the decision pending. `unavailable` and an
 * answer of the wrong shape leave it pending; an elicitation answer must be a JSON object (the kernel
 * validates it against the schema).
 */
export function decisionForAnswer(
  pending: PendingDecision,
  answer: HostUiResponse,
  options: DecisionAnswerOptions = {},
): Decision | undefined {
  if (answer.status === "dismissed" && (pending.kind !== "elicitation" || options.onDismiss === "reject")) {
    return { approvalId: pending.approvalId, outcome: "reject_once", ...(options.dismissReason ? { reason: options.dismissReason } : {}) };
  }
  if (answer.status !== "answered") return undefined;
  if (pending.kind !== "elicitation") {
    if (typeof answer.value !== "boolean") return undefined;
    return { approvalId: pending.approvalId, outcome: answer.value ? "allow_once" : "reject_once" };
  }
  if (typeof answer.value !== "string") return undefined;
  let value: unknown;
  try {
    value = options.property ? { [options.property]: answer.value } : JSON.parse(answer.value);
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return { approvalId: pending.approvalId, outcome: "allow_once", elicitation: value as JsonObject };
}

/**
 * Whether `answer` is a well-formed host-UI response to `request`: `dismissed` and `unavailable` always are;
 * `answered` needs the value shape of the request's kind, and an unknown kind accepts no value.
 */
export function validDecisionAnswer(request: { readonly kind: HostUiRequestKind }, answer: unknown): answer is HostUiResponse {
  if (answer === null || typeof answer !== "object") return false;
  const status = (answer as { status?: unknown }).status;
  if (status === "dismissed" || status === "unavailable") return true;
  if (status !== "answered") return false;
  const value = (answer as { value?: unknown }).value;
  switch (request.kind) {
    case "confirm":
      return typeof value === "boolean";
    case "input":
      return typeof value === "string";
    case "select":
      return typeof value === "string" || (Array.isArray(value) && value.every((item) => typeof item === "string"));
    case "terminal":
      return value !== null && typeof value === "object" && Number.isInteger((value as { exitCode?: unknown }).exitCode);
    case "secret":
      return value === undefined || typeof value === "string";
    default:
      return value === undefined;
  }
}
